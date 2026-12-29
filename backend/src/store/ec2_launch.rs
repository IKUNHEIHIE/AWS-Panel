use super::*;
use crate::models::Ec2Launch;

impl AppStore {
    pub fn ec2_launch(&self, account: &str, region: &str, request: &str) -> Option<Ec2Launch> {
        let guard = self.inner.read().unwrap();
        let scope = |r: &&Ec2Launch| r.account_id == account && r.region == region;
        let mut scoped = guard.persisted.ec2_launches.iter().filter(scope);
        scoped
            .clone()
            .find(|r| r.request_id == request)
            .or_else(|| scoped.find(|r| r.instance_ids.is_none()))
            .cloned()
    }

    // Serialize reservations across browser tabs. A failed vault write must prevent RunInstances.
    pub fn reserve_ec2_launch(&self, record: Ec2Launch) -> Result<bool, String> {
        let mut guard = self.inner.write().unwrap();
        let mut next = guard.persisted.clone();
        next.ec2_launches.retain(|r| {
            r.instance_ids.is_none() || r.created_at >= Utc::now().timestamp() - 7 * 86400
        });
        if next.ec2_launches.iter().any(|r| {
            r.account_id == record.account_id
                && r.region == record.region
                && (r.request_id == record.request_id || r.instance_ids.is_none())
        }) {
            return Ok(false);
        }
        next.ec2_launches.push(record);
        self.save_locked(&next)?;
        guard.persisted = next;
        Ok(true)
    }

    pub fn finish_ec2_launch(&self, record: &Ec2Launch, ids: &[String]) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let mut next = guard.persisted.clone();
        let pending = next
            .ec2_launches
            .iter_mut()
            .find(|r| {
                r.account_id == record.account_id
                    && r.region == record.region
                    && r.request_id == record.request_id
                    && r.token == record.token
            })
            .ok_or("创建记录不存在")?;
        if let Some(previous) = &pending.instance_ids {
            return if previous == ids {
                Ok(())
            } else {
                Err("创建记录已更新".into())
            };
        }
        if !ids.is_empty() && ids.len() != pending.count as usize {
            return Err("实例数量尚未确认".into());
        }
        let password = std::mem::take(&mut pending.password);
        if !password.is_empty() {
            for id in ids {
                // A password reset after an ambiguous launch takes precedence.
                if next.instance_passwords.iter().any(|p| {
                    p.service == "ec2"
                        && p.account_id == pending.account_id
                        && p.region == pending.region
                        && p.instance_ref == *id
                }) {
                    continue;
                }
                next.instance_passwords.push(StoredInstancePassword {
                    account_id: pending.account_id.clone(),
                    region: pending.region.clone(),
                    service: "ec2".into(),
                    instance_ref: id.clone(),
                    username: pending.username.clone(),
                    password: password.clone(),
                    saved_at: Utc::now().to_rfc3339(),
                });
            }
        }
        pending.instance_ids = Some(ids.to_vec());
        self.save_locked(&next)?;
        guard.persisted = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attempt() -> Ec2Launch {
        Ec2Launch {
            request_id: Uuid::new_v4().to_string(),
            token: Uuid::new_v4().to_string(),
            account_id: "alpha".into(),
            region: "region".into(),
            username: "root".into(),
            password: "a synthetic test string".into(),
            created_at: Utc::now().timestamp(),
            count: 2,
            instance_ids: None,
        }
    }

    #[test]
    fn interrupted_launch_recovers_once_in_the_original_scope() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = AppStore::init(dir.clone()).unwrap();
        let req = attempt();
        assert!(store.reserve_ec2_launch(req.clone()).unwrap());
        assert!(!store.reserve_ec2_launch(attempt()).unwrap());
        assert!(store
            .ec2_launch("beta", "region", &req.request_id)
            .is_none());
        assert!(store
            .ec2_launch("alpha", "other", &req.request_id)
            .is_none());
        assert!(!fs::read_to_string(&store.store_path)
            .unwrap()
            .contains(&req.password));
        let restored = AppStore::init(dir.clone()).unwrap();
        let pending = restored.ec2_launch("alpha", "region", "").unwrap();
        let ids = vec!["i-a".to_owned(), "i-b".to_owned()];
        assert!(restored.finish_ec2_launch(&pending, &ids[..1]).is_err());
        restored.finish_ec2_launch(&pending, &ids).unwrap();
        restored.finish_ec2_launch(&pending, &ids).unwrap();
        assert!(!restored.reserve_ec2_launch(req.clone()).unwrap());
        assert!(restored.reserve_ec2_launch(attempt()).unwrap());
        let saved = AppStore::init(dir.clone()).unwrap();
        let result = saved
            .ec2_launch("alpha", "region", &req.request_id)
            .unwrap();
        assert!(result.password.is_empty());
        assert_eq!(result.instance_ids, Some(ids.clone()));
        for id in ids {
            assert_eq!(
                saved
                    .get_instance_password("ec2", "alpha", "region", &id)
                    .unwrap()
                    .password,
                req.password
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn vault_failure_does_not_publish_unwritten_credentials_or_launches() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let mut s = AppStore::init(dir.clone()).unwrap();
        s.save_instance_password("ec2", "a", "region", "id", "root", "original")
            .unwrap();
        let before = fs::read(&s.store_path).unwrap();
        s.store_path = dir.join("blocked");
        fs::create_dir(&s.store_path).unwrap();
        assert!(s
            .save_instance_password("ec2", "a", "region", "id", "root", "new")
            .is_err());
        assert!(s.reserve_ec2_launch(attempt()).is_err());
        assert_eq!(
            s.get_instance_password("ec2", "a", "region", "id")
                .unwrap()
                .password,
            "original"
        );
        assert!(s.ec2_launch("alpha", "region", "").is_none());
        assert_eq!(before, fs::read(dir.join("store.enc.json")).unwrap());
        assert!(fs::read_dir(&dir).unwrap().all(|p| !p
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")));
        fs::remove_dir_all(dir).unwrap();
    }
}
