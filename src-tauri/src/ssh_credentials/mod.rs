pub mod commands;

const SERVICE: &str = "oterm-ssh";

#[cfg(not(target_os = "linux"))]
fn entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, id).map_err(|err| format!("Keyring unavailable: {err}"))
}

#[cfg(target_os = "linux")]
fn entry(id: &str) -> Result<keyring::Entry, String> {
    // Keyring v3 marked entries in the login collection with target=default.
    keyring::Entry::store_status()
        .as_ref()
        .map_err(|err| format!("Keyring unavailable: {err}"))?;
    let modifiers = std::collections::HashMap::from([("target", "default")]);
    let inner = keyring_core::Entry::new_with_modifiers(SERVICE, id, &modifiers)
        .map_err(|err| format!("Keyring unavailable: {err}"))?;
    Ok(keyring::Entry { inner })
}

pub fn set_secret(id: &str, secret: &str) -> Result<(), String> {
    entry(id)?
        .set_password(secret)
        .map_err(|err| format!("Could not store credential: {err}"))
}

pub fn get_secret(id: &str) -> Result<Option<String>, String> {
    match entry(id)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!("Could not read credential: {err}")),
    }
}

pub fn delete_secret(id: &str) -> Result<(), String> {
    match entry(id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(format!("Could not delete credential: {err}")),
    }
}

pub fn password_key(endpoint_id: &str) -> String {
    format!("host:{endpoint_id}:password")
}

pub fn identity_passphrase_key(identity_id: &str) -> String {
    format!("identity:{identity_id}:passphrase")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_previous_credential_identifiers() {
        assert_eq!(SERVICE, "oterm-ssh");
        assert_eq!(password_key("fixture"), "host:fixture:password");
        assert_eq!(
            identity_passphrase_key("fixture"),
            "identity:fixture:passphrase"
        );
    }
}
