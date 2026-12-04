import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "../i18n/locales";

/**
 * The language the invite page shows to someone who has never saved settings in this browser: the
 * browser's own, because the app's language setting starts as English rather than following it.
 * Null keeps the app's language.
 */
export function kinInviteLocale(
  hasSavedSettings: boolean,
  browserLocales: ReadonlyArray<string>,
): string | null {
  if (hasSavedSettings) return null;
  const { catalogLocale } = resolveWebLocaleSelection("system", browserLocales);
  return catalogLocale === DEFAULT_LOCALE ? null : catalogLocale;
}
