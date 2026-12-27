import type { Lang } from '../utils/i18n';
import type { PaprAppListing } from '../utils/marketAppTypes';

export function filterMarketListings(
  appListings: PaprAppListing[],
  kindFilter: 'all' | 'plugin' | 'app',
  selectedTag: string | null,
  searchQuery: string,
  _lang: Lang | undefined,
): PaprAppListing[] {
  const q = searchQuery.trim().toLowerCase();
  return appListings.filter((app) => {
    if (kindFilter !== 'all' && app.kind !== kindFilter) return false;
    if (selectedTag && (!Array.isArray(app.tags) || !app.tags.includes(selectedTag))) return false;
    if (!q) return true;
    return [app.id, app.name, app.title, app.titleEn, app.description, app.descriptionEn, app.author, ...app.tags]
      .some((field) => field?.toLowerCase().includes(q));
  });
}
