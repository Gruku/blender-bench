// User intent: a child the app starts must see tools installed after the app itself started, so PATH is re-read
// from the registry at spawn time and merged behind the stale inherited one (never via set_var on the running process).

use std::ffi::OsString;

/// Merges PATH lists: the first list's entries keep their order, then entries of the later lists that are missing.
/// Empty entries are dropped; entries match case-insensitively, ignoring quotes and trailing slashes.
pub fn merge_path_lists(lists: &[&str], sep: char) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<&str> = Vec::new();
    for entry in lists.iter().flat_map(|l| l.split(sep)) {
        let entry = entry.trim();
        let key = entry.trim_matches('"').trim_end_matches(['\\', '/']).to_lowercase();
        if key.is_empty() {
            continue;
        }
        if seen.insert(key) {
            out.push(entry);
        }
    }
    out.join(&sep.to_string())
}

/// The PATH a child should get: this process's entries first, then machine and user registry entries it lacks.
/// The current PATH unchanged off Windows or when it is not valid Unicode; a failed registry read adds nothing.
pub fn fresh_path() -> OsString {
    let current = std::env::var_os("PATH").unwrap_or_default();
    #[cfg(windows)]
    {
        let Some(cur) = current.to_str() else { return current };
        let machine = registry_path(false).unwrap_or_default();
        let user = registry_path(true).unwrap_or_default();
        OsString::from(merge_path_lists(&[cur, &machine, &user], ';'))
    }
    #[cfg(not(windows))]
    current
}

/// Sets the fresh PATH on a tokio command; call it before the caller's own env so an explicit PATH wins.
pub fn apply_tokio(cmd: &mut tokio::process::Command) {
    cmd.env("PATH", fresh_path());
}

/// REG_SZ / REG_EXPAND_SZ value "Path" of the user (HKCU\Environment) or machine environment key, expanded.
#[cfg(windows)]
fn registry_path(user: bool) -> Option<String> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ};
    let (root, sub) = if user {
        (HKEY_CURRENT_USER, "Environment")
    } else {
        (HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
    };
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (sub, name) = (wide(sub), wide("Path"));
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let mut bytes: u32 = 0;
    // SAFETY: valid NUL-terminated strings; a null data pointer asks only for the size.
    let rc = unsafe { RegGetValueW(root, sub.as_ptr(), name.as_ptr(), flags, std::ptr::null_mut(), std::ptr::null_mut(), &mut bytes) };
    if rc != 0 || bytes == 0 {
        return None;
    }
    let mut buf = vec![0u16; (bytes as usize).div_ceil(2) + 1];
    let mut bytes = (buf.len() * 2) as u32;
    // SAFETY: buf holds `bytes` writable bytes.
    let rc = unsafe { RegGetValueW(root, sub.as_ptr(), name.as_ptr(), flags, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut bytes) };
    if rc != 0 {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..len]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_current_order_and_appends_missing() {
        assert_eq!(merge_path_lists(&["C:\\b;C:\\a", "C:\\c;C:\\a", "C:\\d"], ';'), "C:\\b;C:\\a;C:\\c;C:\\d");
    }

    #[test]
    fn drops_duplicates_differing_in_case_or_trailing_slash() {
        assert_eq!(merge_path_lists(&["C:\\Tools\\", "c:\\tools;C:\\TOOLS/;C:\\new\\"], ';'), "C:\\Tools\\;C:\\new\\");
    }

    #[test]
    fn drops_empty_entries() {
        assert_eq!(merge_path_lists(&[";C:\\a;;", " ;C:\\b;"], ';'), "C:\\a;C:\\b");
        assert_eq!(merge_path_lists(&["", ""], ';'), "");
    }

    #[test]
    fn quoted_entry_matches_unquoted() {
        assert_eq!(merge_path_lists(&["\"C:\\a b\"", "C:\\a b"], ';'), "\"C:\\a b\"");
    }

    #[cfg(windows)]
    #[test]
    fn registry_entries_are_added_and_expanded() {
        let user = registry_path(true).expect("HKCU Path");
        let machine = registry_path(false).expect("HKLM Path");
        assert!(!machine.contains('%') || !machine.to_lowercase().contains("%systemroot%"), "REG_EXPAND_SZ not expanded: {machine}");
        let fresh = fresh_path().into_string().unwrap().to_lowercase();
        for entry in user.split(';').chain(machine.split(';')).map(str::trim).filter(|e| !e.is_empty()) {
            assert!(fresh.contains(&entry.trim_end_matches('\\').to_lowercase()), "missing {entry}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn fresh_path_keeps_current_entries_first() {
        let cur = std::env::var("PATH").unwrap();
        let fresh = fresh_path().into_string().unwrap();
        let first = cur.split(';').find(|e| !e.trim().is_empty()).unwrap();
        assert!(fresh.starts_with(first));
        let lower = fresh.to_lowercase();
        for entry in cur.split(';').map(str::trim).filter(|e| !e.is_empty()) {
            assert!(lower.contains(&entry.trim_end_matches('\\').to_lowercase()), "lost {entry}");
        }
    }
}
