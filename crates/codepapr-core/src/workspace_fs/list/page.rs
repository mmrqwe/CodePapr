use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::super::types::DirectoryRange;
use super::Listing;

#[cfg(test)]
mod tests;

/// A name is only compared to entries observed in the requested directory.
/// It is never used to open a path. Forward and backward boundaries are
/// exclusive; `from` includes an external selection or a refresh anchor.
#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "direction",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DirectoryPage {
    First,
    After { name: String, is_dir: bool },
    Before { name: String, is_dir: bool },
    From { name: String, is_dir: bool },
}

impl Listing<'_> {
    pub(super) fn collect_page(
        &mut self,
        directory: &Path,
        request: DirectoryPage,
        limit: usize,
    ) -> Result<Option<DirectoryRange>, String> {
        let reverse = matches!(request, DirectoryPage::Before { .. });
        let inclusive = matches!(request, DirectoryPage::From { .. });
        let anchor = match request {
            DirectoryPage::First => None,
            DirectoryPage::After { name, is_dir }
            | DirectoryPage::Before { name, is_dir }
            | DirectoryPage::From { name, is_dir } => Some((!is_dir, name.into())),
        };
        // One bounded window, even for a name far beyond the initial page.
        // Count only visible direct children. Descendants retain their own budget.
        let mut page = BTreeMap::new();
        let mut total = 0;
        let mut skipped = 0;
        for child in fs::read_dir(directory)
            .map_err(|err| format!("无法读取目录 {}: {err}", directory.display()))?
        {
            let child = child.map_err(|err| format!("读取目录失败: {err}"))?;
            let name = child.file_name();
            let Some(meta) = self.visible_metadata(&child, &name) else {
                continue;
            };
            total += 1;
            let key = (!meta.is_dir(), name);
            if anchor.as_ref().is_some_and(|boundary| {
                if reverse {
                    &key >= boundary
                } else if inclusive {
                    &key < boundary
                } else {
                    &key <= boundary
                }
            }) {
                skipped += 1;
                continue;
            }
            if page.len() == limit {
                let outside = if reverse {
                    page.first_key_value()
                        .is_some_and(|(first, _)| &key < first)
                } else {
                    page.last_key_value().is_some_and(|(last, _)| &key > last)
                };
                if outside {
                    continue;
                }
            }
            page.insert(key, meta);
            if page.len() > limit {
                if reverse {
                    page.pop_first();
                } else {
                    page.pop_last();
                }
            }
        }

        // Files can disappear between reads. Fall back once if an anchor
        // becomes unreachable or a directory fits in a normal listing again.
        if anchor.is_some() && (page.is_empty() || total <= limit) {
            return self.collect_page(directory, DirectoryPage::First, limit);
        }
        let range = (total > limit).then(|| DirectoryRange {
            start: if reverse {
                total - skipped - page.len()
            } else {
                skipped
            },
            total,
        });
        // A short final page still lists just this level. Mixing descendants
        // into it would distort both range counts and navigation anchors.
        let budget = if range.is_some() {
            self.truncated = true;
            page.len()
        } else {
            limit
        };
        self.append_siblings(
            directory,
            0,
            budget,
            page.into_iter().map(|((_, name), meta)| (name, meta)),
        )?;
        Ok(range)
    }
}
