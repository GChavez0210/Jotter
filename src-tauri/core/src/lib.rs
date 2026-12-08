//! Vault logic with no window or webview in it: the Jotter app and the `jotter` command-line
//! tool both build on this crate, so a note is read, indexed, and written the same way by each.

pub mod agent;
pub mod ai_access;
pub mod ai_folder;
pub mod frontmatter;
pub mod fs_atomic;
pub mod health;
pub mod index;
pub mod link_update;
pub mod links;
pub mod md_scan;
pub mod os_trash;
pub mod plain;
pub mod platform;
pub mod recovery;
pub mod recycle;
pub mod search;
pub mod semantic;
pub mod tag_rename;
pub mod tasks;
pub mod types;
pub mod vault;
pub mod vault_lock;
pub mod vector_store;
pub mod versions;
