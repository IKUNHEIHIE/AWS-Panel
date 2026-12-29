use super::*;

impl From<&StoredKeyPair> for ManagedKeyPairSummary {
    fn from(k: &StoredKeyPair) -> Self {
        Self {
            id: k.id.clone(),
            region: k.region.clone(),
            key_name: k.key_name.clone(),
            key_pair_id: k.key_pair_id.clone(),
            created_at: k.created_at.clone(),
        }
    }
}

impl AppStore {
    pub fn list_managed_keys(
        &self,
        owner: &str,
        region: Option<&str>,
    ) -> Vec<ManagedKeyPairSummary> {
        let guard = self.inner.read().unwrap();
        guard
            .persisted
            .managed_keys
            .iter()
            .rev()
            .filter(|k| {
                !owner.is_empty()
                    && k.owner == owner
                    && region.is_none_or(|r| r.is_empty() || k.region == r)
            })
            .map(ManagedKeyPairSummary::from)
            .collect()
    }

    pub fn has_unbound_key(&self, region: &str, name: Option<&str>) -> bool {
        self.inner
            .read()
            .unwrap()
            .persisted
            .managed_keys
            .iter()
            .any(|k| {
                k.owner.is_empty()
                    && !k.key_pair_id.is_empty()
                    && k.region == region
                    && name.is_none_or(|n| n == k.key_name)
            })
    }

    // Legacy records have no owner. Match only AWS-returned IDs, never a browser-supplied name alone.
    pub fn bind_verified_keys(
        &self,
        owner: &str,
        region: &str,
        verified: &[(String, String)],
    ) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let mut next = guard.persisted.clone();
        let mut changed = false;
        for key in &mut next.managed_keys {
            if key.owner.is_empty()
                && key.region == region
                && !key.key_pair_id.is_empty()
                && verified
                    .iter()
                    .any(|(id, name)| id == &key.key_pair_id && name == &key.key_name)
            {
                key.owner = owner.into();
                changed = true;
            }
        }
        if changed {
            self.save_locked(&next)?;
            guard.persisted = next;
        }
        Ok(())
    }

    pub fn save_managed_key(
        &self,
        owner: &str,
        region: String,
        key_name: String,
        key_pair_id: String,
        private_key_pem: String,
    ) -> Result<ManagedKeyPairSummary, String> {
        let mut guard = self.inner.write().unwrap();
        let entry = StoredKeyPair {
            id: Uuid::new_v4().to_string(),
            owner: owner.into(),
            region,
            key_name,
            key_pair_id,
            private_key_pem,
            created_at: Utc::now().to_rfc3339(),
        };
        let summary = ManagedKeyPairSummary::from(&entry);
        let mut next = guard.persisted.clone();
        next.managed_keys.push(entry);
        self.save_locked(&next)?;
        guard.persisted = next;
        Ok(summary)
    }

    pub fn get_managed_key_full(&self, owner: &str, id: &str) -> Option<StoredKeyPair> {
        self.inner
            .read()
            .unwrap()
            .persisted
            .managed_keys
            .iter()
            .find(|k| !owner.is_empty() && k.owner == owner && k.id == id)
            .cloned()
    }

    pub fn delete_managed_key(&self, owner: &str, id: &str) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let mut next = guard.persisted.clone();
        next.managed_keys
            .retain(|k| owner.is_empty() || k.owner != owner || k.id != id);
        if next.managed_keys.len() == guard.persisted.managed_keys.len() {
            return Err("托管密钥不存在".into());
        }
        self.save_locked(&next)?;
        guard.persisted = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_name_keys_cannot_overwrite_or_cross_accounts() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = AppStore::init(dir.clone()).unwrap();
        let create = |owner: &str, id: &str| {
            store
                .save_managed_key(
                    owner,
                    "region".into(),
                    "web".into(),
                    id.into(),
                    "dummy".into(),
                )
                .unwrap()
        };
        let a = create("a", "key-a");
        let b = create("b", "key-b");
        let legacy = create("", "key-old");
        assert_eq!(store.list_managed_keys("a", Some("region")).len(), 1);
        assert!(store.get_managed_key_full("b", &a.id).is_none());
        assert!(store.delete_managed_key("a", &b.id).is_err());
        assert!(store.get_managed_key_full("a", &legacy.id).is_none());
        store
            .bind_verified_keys("a", "region", &[("key-a".into(), "web".into())])
            .unwrap();
        assert!(store.has_unbound_key("region", Some("web")));
        store
            .bind_verified_keys("c", "region", &[("key-old".into(), "web".into())])
            .unwrap();
        let saved = AppStore::init(dir.clone()).unwrap();
        assert!(saved.get_managed_key_full("c", &legacy.id).is_some());
        assert!(saved.get_managed_key_full("a", &a.id).is_some());
        assert!(saved.get_managed_key_full("b", &b.id).is_some());
        assert_ne!(
            vault_owner(TEMP_ACCOUNT_ID, "one"),
            vault_owner(TEMP_ACCOUNT_ID, "two")
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
