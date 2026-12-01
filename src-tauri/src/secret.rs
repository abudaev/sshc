// Secret encryption bound to the current OS user (DPAPI on Windows).

use base64::{engine::general_purpose::STANDARD as B64, Engine};

pub fn available() -> bool {
    cfg!(windows)
}

#[cfg(windows)]
pub fn protect(value: &str) -> Option<String> {
    dpapi::protect(value.as_bytes()).map(|v| B64.encode(v))
}

#[cfg(windows)]
pub fn unprotect(enc: &str) -> Option<String> {
    let raw = B64.decode(enc).ok()?;
    String::from_utf8(dpapi::unprotect(&raw)?).ok()
}

#[cfg(not(windows))]
pub fn protect(_value: &str) -> Option<String> {
    let _ = &B64;
    None
}

#[cfg(not(windows))]
pub fn unprotect(_enc: &str) -> Option<String> {
    None
}

#[cfg(windows)]
mod dpapi {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    unsafe fn take(blob: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = std::slice::from_raw_parts(blob.pbData, blob.cbData as usize).to_vec();
        LocalFree(blob.pbData as _);
        v
    }

    pub fn protect(data: &[u8]) -> Option<Vec<u8>> {
        unsafe {
            let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
            if CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) == 0 {
                return None;
            }
            Some(take(out))
        }
    }

    pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
        unsafe {
            let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
            if CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) == 0 {
                return None;
            }
            Some(take(out))
        }
    }
}
