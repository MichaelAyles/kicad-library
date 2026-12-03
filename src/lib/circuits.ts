/**
 * Circuit data for the browser, from the API worker. The session cookie goes
 * with every same-origin request, so the API decides what each user may see.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The circuit was delisted (HTTP 410). */
export class CircuitGoneError extends ApiError {
  constructor() {
    super(410, "This circuit has been removed");
    this.name = "CircuitGoneError";
  }
}

/** Throw an ApiError with the API's `error` message unless the response is OK. */
export async function ensureOk(res: Response, fallback: string): Promise<Response> {
  if (res.ok) return res;
  if (res.status === 410) throw new CircuitGoneError();
  let message = fallback;
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === "string") message = body.error;
    else if (typeof body.message === "string") message = body.message;
  } catch {
    // Not JSON
  }
  throw new ApiError(res.status, message);
}

async function apiJson<T>(path: string, init: RequestInit, fallback: string): Promise<T> {
  const res = await ensureOk(
    await fetch(path, { credentials: "same-origin", ...init }),
    fallback,
  );
  return (await res.json()) as T;
}

/**
 * Shuffle circuits that have equal scores to randomize their order
 * This gives all circuits with the same metric a fair chance at visibility
 */
function shuffleEqualScores(
  circuits: Circuit[],
  sortBy: "copies" | "recent" | "favorites",
): Circuit[] {
  if (circuits.length === 0) return circuits;

  const getScoreKey = (sortBy: string): keyof Circuit => {
    switch (sortBy) {
      case "copies":
        return "copy_count";
      case "favorites":
        return "favorite_count";
      case "recent":
        return "created_at";
      default:
        return "copy_count";
    }
  };

  const scoreKey = getScoreKey(sortBy);
  const result: Circuit[] = [];
  let currentGroup: Circuit[] = [];
  let currentScore: any = null;

  // Group circuits by their score
  circuits.forEach((circuit, index) => {
    const score = circuit[scoreKey];

    if (currentScore === null || score === currentScore) {
      // Same score, add to current group
      currentGroup.push(circuit);
      currentScore = score;
    } else {
      // Different score, shuffle and flush current group
      if (currentGroup.length > 1) {
        // Fisher-Yates shuffle for groups with ties
        for (let i = currentGroup.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [currentGroup[i], currentGroup[j]] = [
            currentGroup[j],
            currentGroup[i],
          ];
        }
      }
      result.push(...currentGroup);

      // Start new group
      currentGroup = [circuit];
      currentScore = score;
    }

    // Handle last group
    if (index === circuits.length - 1) {
      if (currentGroup.length > 1) {
        for (let i = currentGroup.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [currentGroup[i], currentGroup[j]] = [
            currentGroup[j],
            currentGroup[i],
          ];
        }
      }
      result.push(...currentGroup);
    }
  });

  return result;
}

export interface Circuit {
  id: string;
  slug: string;
  title: string;
  description: string;
  user_id: string;
  schematic_r2_url: string | null; // R2 URL for processed schematic (KiCanvas-ready)
  tags: string[];
  category: string | null;
  license: string;
  view_count: number;
  copy_count: number;
  favorite_count: number;
  comment_count: number;
  thumbnail_light_url: string | null;
  thumbnail_dark_url: string | null;
  thumbnail_version: number;
  status: "public" | "private" | "delisted";
  /** status === "public" */
  is_public: boolean;
  is_featured: boolean;
  sheet_size: string | null; // A4, A3, A2, or null for auto-detect
  /** The paper size the processed schematic uses */
  paper_size: string | null;
  github_owner: string | null;
  github_repo: string | null;
  created_at: string;
  updated_at: string;
  user?: {
    id: string;
    username: string;
    avatar_url: string | null;
  };
}

export interface CircuitsResponse {
  circuits: Circuit[];
  total: number;
}

export async function getCircuits(
  limit = 12,
  offset = 0,
  sortBy: "copies" | "recent" | "favorites" = "copies",
  excludeImported = false,
): Promise<CircuitsResponse> {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    sort: sortBy,
  });
  if (excludeImported) params.set("excludeImported", "true");
  const data = await apiJson<CircuitsResponse>(
    `/api/circuits?${params}`,
    {},
    "Failed to load circuits",
  );
  // Randomize order for circuits with equal scores (ties)
  return {
    circuits: shuffleEqualScores(data.circuits ?? [], sortBy),
    total: data.total ?? 0,
  };
}

export interface CircuitLookup {
  circuit: Circuit;
  isFavorited: boolean;
}

/**
 * A circuit the signed-in user may see (public, or their own), or null.
 * Throws CircuitGoneError for delisted circuits.
 */
export async function getCircuitBySlug(slug: string): Promise<CircuitLookup | null> {
  const res = await fetch(`/api/circuits/by-slug/${encodeURIComponent(slug)}`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (res.status === 404) return null;
  await ensureOk(res, "Failed to load circuit");
  const body = (await res.json()) as { circuit: Circuit; is_favorited: boolean };
  return { circuit: body.circuit, isFavorited: body.is_favorited };
}

/** The circuit's original S-expression (snippet or full file), as uploaded. */
export async function getCircuitSource(circuitId: string): Promise<string> {
  const res = await ensureOk(
    await fetch(`/api/circuits/${encodeURIComponent(circuitId)}/source`, {
      credentials: "same-origin",
    }),
    "Failed to load the schematic",
  );
  return res.text();
}

/** Count a view (best effort: never blocks the page). */
export async function incrementViewCount(circuitId: string): Promise<void> {
  try {
    await fetch(`/api/circuits/${encodeURIComponent(circuitId)}/view`, {
      method: "POST",
      credentials: "same-origin",
    });
  } catch (error) {
    console.error("Error incrementing view count:", error);
  }
}

export async function incrementCopyCount(circuitId: string): Promise<void> {
  await ensureOk(
    await fetch(`/api/circuits/${encodeURIComponent(circuitId)}/copy`, {
      method: "POST",
      credentials: "same-origin",
    }),
    "Failed to count the copy",
  );
}

/** Favourite or unfavourite a circuit; returns the new state. */
export async function setFavorite(circuitId: string, favorited: boolean): Promise<boolean> {
  const body = await apiJson<{ favorited: boolean }>(
    `/api/circuits/${encodeURIComponent(circuitId)}/favorite`,
    { method: favorited ? "PUT" : "DELETE" },
    "Failed to update favorite",
  );
  return body.favorited;
}
