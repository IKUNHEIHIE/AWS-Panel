use super::{AppStore, AzureAccount, AzureLogin, Utc};
use crate::models::{AzureLaunch, PendingAzureLogin};

impl AppStore {
    pub fn pending_azure_launches(&self) -> Vec<AzureLaunch> {
        self.inner
            .read()
            .unwrap()
            .persisted
            .pending_azure_logins
            .iter()
            .map(|entry| entry.launch.clone())
            .collect()
    }

    // Persist before sending the ARM request. A retry must never replace the first password.
    pub fn stage_azure_login(
        &self,
        owner: &AzureAccount,
        pending: PendingAzureLogin,
    ) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let mut next = guard.persisted.clone();
        let target = &pending.launch;
        if !next.azure_accounts.iter().any(|a| {
            a.account.id == target.account_id
                && a.account.tenant == owner.tenant
                && a.account.app_id == owner.app_id
                && a.account
                    .subscriptions
                    .iter()
                    .any(|s| s.id == target.subscription)
        }) {
            return Err("Azure 账户或订阅已变化，未提交虚拟机部署".into());
        }
        if next.pending_azure_logins.iter().any(|p| {
            p.launch.account_id == target.account_id
                && p.launch.subscription == target.subscription
                && p.launch.group.eq_ignore_ascii_case(&target.group)
                && p.launch.deployment == target.deployment
        }) {
            return Err("部署编号已受理，请查询原部署进度".into());
        }
        next.pending_azure_logins.push(pending);
        self.save_locked(&next)
            .map_err(|_| "无法加密暂存密码，未提交虚拟机部署，请检查面板存储")?;
        guard.persisted = next;
        Ok(())
    }

    // Consume a particular staged record in the same encrypted write that binds it to the VM.
    // Never overwrite a newer login, even if multiple status requests finish together.
    pub fn finish_azure_login(
        &self,
        target: &AzureLaunch,
        vm_id: Option<&str>,
    ) -> Result<bool, String> {
        let mut guard = self.inner.write().unwrap();
        let Some(index) = guard
            .persisted
            .pending_azure_logins
            .iter()
            .position(|p| p.launch == *target)
        else {
            return Ok(false);
        };
        let mut next = guard.persisted.clone();
        let pending = next.pending_azure_logins.remove(index);
        let mut saved = false;
        if let Some(id) = vm_id {
            if target.expires_at > Utc::now().timestamp()
                && next.azure_accounts.iter().any(|a| {
                    a.account.id == target.account_id
                        && a.account
                            .subscriptions
                            .iter()
                            .any(|s| s.id == target.subscription)
                })
                && !next.azure_logins.iter().any(|l| {
                    l.account_id == target.account_id
                        && l.subscription == target.subscription
                        && l.vm_id == id
                })
            {
                next.azure_logins.push(AzureLogin {
                    account_id: target.account_id.clone(),
                    subscription: target.subscription.clone(),
                    vm_id: id.into(),
                    username: pending.username,
                    kind: "password".into(),
                    secret: pending.secret,
                });
                saved = true;
            }
        }
        self.save_locked(&next)?;
        guard.persisted = next;
        Ok(saved)
    }
}
