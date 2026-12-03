"use client";

import { useState, useEffect, useRef } from "react";
import { useTheme } from "next-themes";
import { loadKiCanvas } from "@/lib/kicanvas-loader";

/** How long a viewer may take to load before we offer a retry. */
const LOAD_TIMEOUT_MS = 20_000;

// Declare the kicanvas-embed custom element for TypeScript (React 19 scopes
// JSX under the "react" module rather than the global namespace)
declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "kicanvas-embed": React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement> & {
          src?: string;
          content?: string;
          controls?: "none" | "basic" | "full";
          theme?: string;
        },
        HTMLElement
      >;
    }
  }
}

// Extended interface for the KiCanvas element (accessed via ref)
interface KiCanvasElement extends HTMLElement {
  theme: "kicad" | "witchhazel";
  loaded: boolean;
}

interface KiCanvasProps {
  /** Circuit slug to load from API endpoint (e.g., "my-circuit") */
  slug?: string;
  /** Direct URL to a schematic file */
  src?: string;
  /** Raw schematic text (full file or clipboard snippet), rendered without a request */
  content?: string;
  /** Controls level */
  controls?: "none" | "basic" | "full";
  /** Explicit theme - 'kicad' for light, 'witchhazel' for dark. If not set, syncs with page theme */
  theme?: "kicad" | "witchhazel";
  /** Additional styling */
  className?: string;
  /** Height of the viewer */
  height?: string | number;
  /** Width of the viewer */
  width?: string | number;
  /** Circuit ID for copy tracking (optional) */
  circuitId?: string;
  /** Callback when user copies from viewer */
  onCopy?: () => void;
}

/**
 * Unified KiCanvas viewer component
 *
 * Handles all the quirks of rendering KiCad schematics consistently:
 * - Uses API endpoint to strip hierarchical sheets
 * - Handles mounting/hydration
 * - Consistent styling and controls
 * - Syncs theme with page (light/dark mode)
 * - Tracks clipboard copies from viewer
 *
 * Usage:
 * ```tsx
 * // With circuit slug (recommended - handles hierarchical sheets)
 * <KiCanvas slug="my-circuit" controls="full" circuitId="abc-123" onCopy={handleCopy} />
 *
 * // With raw schematic text (e.g. an upload preview)
 * <KiCanvas content={fullFileSexpr} controls="basic" />
 * ```
 */
export function KiCanvas({
  slug,
  src,
  content,
  controls = "basic",
  theme: explicitTheme,
  className = "",
  height = "100%",
  width = "100%",
  circuitId,
  onCopy,
}: KiCanvasProps) {
  const [mounted, setMounted] = useState(false);
  // Bumped by "Retry" to recreate the viewer element (and reload the script
  // if that is what failed)
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const { theme: pageTheme, resolvedTheme } = useTheme();
  const viewerRef = useRef<KiCanvasElement>(null);

  // Prevent hydration mismatch
  useEffect(() => {
    setMounted(true);
  }, []);

  // Load the viewer script, then wait for the schematic to load. KiCanvas
  // reports fetch and parse failures only to the console, so a timeout is
  // how we notice a viewer that will stay blank.
  useEffect(() => {
    if (!mounted) return;
    let cancelled = false;
    let listening: HTMLElement | null = null;
    setStatus("loading");
    const fail = () => {
      if (!cancelled) setStatus("error");
    };
    const timer = setTimeout(fail, LOAD_TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      if (!cancelled) setStatus("loaded");
    };

    loadKiCanvas().then(
      () => {
        if (cancelled) return;
        const viewer = viewerRef.current;
        if (!viewer) return;
        if (viewer.loaded) done();
        else {
          listening = viewer;
          viewer.addEventListener("kicanvas:load", done, { once: true });
        }
      },
      () => {
        clearTimeout(timer);
        fail();
      },
    );

    return () => {
      cancelled = true;
      clearTimeout(timer);
      listening?.removeEventListener("kicanvas:load", done);
    };
  }, [mounted, attempt, slug, src, content]);

  // Determine the KiCanvas theme to use
  // If explicit theme is provided, use it directly
  // Otherwise, sync with page theme
  const kicanvasTheme =
    explicitTheme ||
    ((resolvedTheme || pageTheme) === "dark" ? "witchhazel" : "kicad");

  // Sync theme with KiCanvas (only needed when not using explicit theme via attribute)
  useEffect(() => {
    // If explicit theme is set, it's handled via the theme attribute
    if (explicitTheme) return;
    if (!mounted || !viewerRef.current) return;

    const viewer = viewerRef.current;

    // Function to set theme on the viewer
    const setViewerTheme = () => {
      // Set theme as a property (not attribute!)
      viewer.theme = kicanvasTheme;
      console.log(
        `KiCanvas theme updated to: ${kicanvasTheme} (page theme: ${resolvedTheme || pageTheme})`,
      );
    };

    // Check if viewer is already loaded
    if (viewer.loaded) {
      setViewerTheme();
    } else {
      // Wait for kicanvas:load event
      const handleLoad = () => {
        console.log("KiCanvas loaded, setting theme");
        // Add small delay to ensure internal state is ready
        setTimeout(setViewerTheme, 100);
      };

      viewer.addEventListener("kicanvas:load", handleLoad as any, {
        once: true,
      });

      return () => {
        viewer.removeEventListener("kicanvas:load", handleLoad as any);
      };
    }
  }, [
    mounted,
    attempt,
    pageTheme,
    resolvedTheme,
    explicitTheme,
    kicanvasTheme,
  ]);

  // Track Ctrl+C copies from the viewer
  useEffect(() => {
    if (!mounted || !viewerRef.current) return;

    const viewer = viewerRef.current;

    const handleKeyDown = (e: KeyboardEvent) => {
      // Detect Ctrl+C or Cmd+C
      if ((e.ctrlKey || e.metaKey) && e.key === "c") {
        console.log("Copy detected from KiCanvas viewer");

        // Call the onCopy callback if provided
        if (onCopy) {
          onCopy();
        }
      }
    };

    // Add keyboard event listener to the viewer
    viewer.addEventListener("keydown", handleKeyDown as any);

    return () => {
      viewer.removeEventListener("keydown", handleKeyDown as any);
    };
  }, [mounted, attempt, onCopy]);

  // Determine the source URL
  const schematicUrl = slug ? `/api/schematic/${slug}.kicad_sch` : src;

  if (!schematicUrl && !content) {
    console.error("KiCanvas: One of slug, src or content must be provided");
    return (
      <div
        className={`bg-muted/20 flex items-center justify-center ${className}`}
        style={{ height, width }}
      >
        <p className="text-muted-foreground text-sm">
          Error: No schematic source provided
        </p>
      </div>
    );
  }

  if (!mounted) {
    return (
      <div
        className={`bg-muted/20 animate-pulse ${className}`}
        style={{ height, width }}
      />
    );
  }

  return (
    <div className={`relative ${className}`} style={{ width, height }}>
      <kicanvas-embed
        key={attempt}
        ref={viewerRef as any}
        // Raw content takes precedence over src inside the element
        {...(content ? { content } : { src: schematicUrl })}
        controls={controls}
        theme={kicanvasTheme}
        style={{
          width: "100%",
          height: "100%",
          display: "block",
        }}
      />
      {status === "error" && (
        <div
          role="alert"
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background/90 p-4 text-center"
        >
          <p className="text-sm text-muted-foreground">
            The schematic viewer couldn&apos;t load.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            >
              Retry
            </button>
            {schematicUrl && (
              <a
                href={schematicUrl}
                className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
                download
              >
                Download schematic
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * KiCanvas viewer with a border and background (common styling)
 */
export function KiCanvasCard({
  slug,
  src,
  content,
  controls = "full",
  theme,
  height = "500px",
  circuitId,
  onCopy,
}: Omit<KiCanvasProps, "className" | "width">) {
  return (
    <div
      className="rounded-md overflow-hidden border-2 border-muted"
      style={{ height }}
    >
      <KiCanvas
        slug={slug}
        src={src}
        content={content}
        controls={controls}
        theme={theme}
        height="100%"
        width="100%"
        circuitId={circuitId}
        onCopy={onCopy}
      />
    </div>
  );
}
