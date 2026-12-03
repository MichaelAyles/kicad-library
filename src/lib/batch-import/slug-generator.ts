/**
 * Slug Generation for Batch Import
 *
 * Generates unique, SEO-friendly slugs from subcircuit names and repo names
 * with collision handling
 */

/**
 * Generate a slug from subcircuit name and repo name
 *
 * Format: {subcircuit-name}-{repo-name}
 * Example: "3.3V LDO Regulator" + "esp32-board" → "33v-ldo-regulator-esp32-board"
 *
 * @param subcircuitName - Name of the subcircuit
 * @param repoName - Repository name (without owner)
 * @returns Sanitized slug
 */
export function generateBaseSlug(
  subcircuitName: string,
  repoName: string,
): string {
  // Combine name and repo
  const combined = `${subcircuitName} ${repoName}`;

  return sanitizeSlug(combined);
}

/**
 * Sanitize a string to be slug-safe
 * - Lowercase
 * - Alphanumeric + hyphens only
 * - No consecutive hyphens
 * - No leading/trailing hyphens
 */
export function sanitizeSlug(input: string): string {
  return (
    input
      .toLowerCase()
      .trim()
      // Replace non-alphanumeric with hyphens
      .replace(/[^a-z0-9]+/g, "-")
      // Remove consecutive hyphens
      .replace(/-+/g, "-")
      // Remove leading/trailing hyphens
      .replace(/^-|-$/g, "")
      // Limit length to 100 characters
      .substring(0, 100)
      // Remove trailing hyphen if truncation created one
      .replace(/-$/g, "")
  );
}

/**
 * Generate a unique slug by checking the database and handling collisions
 *
 * If base slug exists, appends -2, -3, etc. until unique
 *
 * @param slugExists - Whether any circuit already uses a slug
 * @param subcircuitName - Name of the subcircuit
 * @param repoName - Repository name
 * @returns Unique slug guaranteed not to exist in database
 */
export async function generateUniqueSlug(
  slugExists: (slug: string) => Promise<boolean>,
  subcircuitName: string,
  repoName: string,
): Promise<string> {
  const baseSlug = generateBaseSlug(subcircuitName, repoName);
  if (!(await slugExists(baseSlug))) return baseSlug;

  // Handle collision - try with counter
  for (let counter = 2; counter < 100; counter++) {
    const uniqueSlug = `${baseSlug}-${counter}`;
    if (!(await slugExists(uniqueSlug))) return uniqueSlug;
  }

  // Fallback: append timestamp if we somehow hit 100 collisions
  return `${baseSlug}-${Date.now()}`;
}

/**
 * Validate that a slug meets CircuitSnips requirements
 *
 * @param slug - Slug to validate
 * @returns true if valid, false otherwise
 */
export function isValidSlug(slug: string): boolean {
  // Must match the database constraint
  const slugRegex = /^[a-z0-9-]+$/;

  return (
    slug.length > 0 &&
    slug.length <= 100 &&
    slugRegex.test(slug) &&
    !slug.startsWith("-") &&
    !slug.endsWith("-")
  );
}
