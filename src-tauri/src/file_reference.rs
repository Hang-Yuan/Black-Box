//! User-initiated local file navigation. Rendering a message never calls this.
use crate::path_access::PathAccessManager;
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Serialize)]
pub struct ResolvedFileReference {
    pub path: String,
    pub candidate_index: usize,
    pub is_dir: bool,
}

pub async fn resolve_clicked_reference(
    access: &PathAccessManager,
    paths: &[String],
    tab_id: &str,
) -> Result<Option<ResolvedFileReference>, String> {
    if paths.len() > 64 { return Err("Too many file reference candidates".into()); }
    let mut access_error = None;
    for (candidate_index, path) in paths.iter().enumerate() {
        let target = Path::new(path);
        if !target.is_absolute() { continue; }
        match std::fs::metadata(target) {
            Ok(meta) if meta.is_file() || meta.is_dir() => {
                let canonical = target.canonicalize()
                    .map_err(|error| format!("Cannot open {path}: {error}"))?;
                access.add_read_grant(tab_id, &canonical).await;
                return Ok(Some(ResolvedFileReference {
                    path: canonical.to_string_lossy().into_owned(),
                    candidate_index,
                    is_dir: meta.is_dir(),
                }));
            }
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                access_error = Some(format!("Cannot access {path}: {error}"));
            }
            _ => {}
        }
    }
    if let Some(error) = access_error { return Err(error); }
    Ok(None)
}

#[tauri::command]
pub async fn resolve_file_reference(
    access: tauri::State<'_, PathAccessManager>,
    paths: Vec<String>,
    tab_id: Option<String>,
) -> Result<Option<ResolvedFileReference>, String> {
    resolve_clicked_reference(&access, &paths, tab_id.as_deref().unwrap_or("file-preview")).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::path_access::PathCapability;

    #[tokio::test]
    async fn clicked_external_file_is_readable_without_authorizing_its_neighbors_or_writes() {
        let dir = std::env::temp_dir().join(format!("bb-file-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("现场 调研.pdf");
        let neighbor = dir.join("private.txt");
        std::fs::write(&target, b"%PDF-1.4").unwrap();
        std::fs::write(&neighbor, b"neighbor").unwrap();
        let access = PathAccessManager::empty();
        assert!(access.validate(&target, None, PathCapability::Read).await.is_err());
        let result = resolve_clicked_reference(&access, &[
            dir.join("missing.pdf").to_string_lossy().into_owned(),
            target.to_string_lossy().into_owned(),
        ], "tab").await.unwrap().unwrap();
        assert_eq!(result.candidate_index, 1);
        assert!(!result.is_dir);
        assert!(access.validate(&target, Some("tab"), PathCapability::Read).await.is_ok());
        assert!(access.validate(&target, Some("other"), PathCapability::Read).await.is_err());
        assert!(access.validate(&target, None, PathCapability::Write).await.is_err());
        assert!(access.validate(&target, None, PathCapability::Delete).await.is_err());
        assert!(access.validate(&neighbor, None, PathCapability::Read).await.is_err());
        access.clear_grants("tab").await;
        assert!(access.validate(&target, None, PathCapability::Read).await.is_err());
    }

    #[tokio::test]
    async fn missing_and_relative_candidates_do_not_grant_access() {
        let access = PathAccessManager::empty();
        assert!(resolve_clicked_reference(&access, &["Cargo.toml".into(),
            format!("/missing-{}/file.pdf", uuid::Uuid::new_v4())], "tab").await.unwrap().is_none());
    }
}
