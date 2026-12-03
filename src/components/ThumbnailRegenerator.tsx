"use client";

import { useState, useEffect, useRef } from "react";
import {
  Loader,
  CheckCircle,
  XCircle,
  AlertTriangle,
  Trash2,
} from "lucide-react";
import { captureThumbnails, dataURLtoBlob } from "@/lib/thumbnail";
import { getCircuitSource } from "@/lib/circuits";
import { KiCanvas, KiCanvasCard } from "@/components/KiCanvas";

interface Circuit {
  id: string;
  slug: string;
  title: string;
  user_id: string;
  thumbnail_light_url: string | null;
  thumbnail_dark_url: string | null;
  thumbnail_version?: number;
}

interface ImporterCircuitsPage {
  circuits: Circuit[];
  total: number;
  withThumbnails: number;
  withoutThumbnails: number;
}

/** A page of the importer account's circuits (admin API; never delisted). */
async function fetchImporterCircuits(
  offset: number,
  limit: number,
  missingOnly = false,
): Promise<ImporterCircuitsPage> {
  const params = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
  });
  if (missingOnly) params.set("missing", "1");
  const response = await fetch(`/api/admin/importer-circuits?${params}`, {
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "Failed to load circuits");
  }
  return data as ImporterCircuitsPage;
}

/** Upload a circuit's regenerated thumbnails as PNG files. */
async function uploadRegeneratedThumbnails(
  circuit: Circuit,
  light: string,
  dark: string,
): Promise<{ lightUrl: string; darkUrl: string; version: number }> {
  const form = new FormData();
  form.set("circuitId", circuit.id);
  form.set("userId", circuit.user_id);
  form.set("light", dataURLtoBlob(light), "light.png");
  form.set("dark", dataURLtoBlob(dark), "dark.png");
  const response = await fetch("/api/admin/regenerate-thumbnail", {
    method: "POST",
    body: form,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "Failed to upload thumbnails");
  }
  return data;
}

interface ProcessingResult {
  circuitId: string;
  title: string;
  status: "pending" | "processing" | "success" | "error";
  error?: string;
  lightUrl?: string;
  darkUrl?: string;
}

export function ThumbnailRegenerator() {
  const [circuits, setCircuits] = useState<Circuit[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isDeletingAll, setIsDeletingAll] = useState(false);
  const [results, setResults] = useState<ProcessingResult[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [selectedCircuits, setSelectedCircuits] = useState<Set<string>>(
    new Set(),
  );
  const [previewCircuitId, setPreviewCircuitId] = useState<string | null>(null);
  const [totalCount, setTotalCount] = useState(0);
  const [withThumbnailsCount, setWithThumbnailsCount] = useState(0);
  const [withoutThumbnailsCount, setWithoutThumbnailsCount] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [forceRegenMode, setForceRegenMode] = useState<"without" | "all">(
    "without",
  );
  const PAGE_SIZE = 100;
  const lightContainerRef = useRef<HTMLDivElement>(null);
  const darkContainerRef = useRef<HTMLDivElement>(null);

  const applyCounts = (page: ImporterCircuitsPage) => {
    setTotalCount(page.total);
    setWithThumbnailsCount(page.withThumbnails);
    setWithoutThumbnailsCount(page.withoutThumbnails);
  };

  // Refresh the thumbnail statistics
  const fetchThumbnailStats = async () => {
    try {
      applyCounts(await fetchImporterCircuits(0, 1));
    } catch (error) {
      console.error("Error fetching thumbnail stats:", error);
    }
  };

  // Fetch the first page of the importer's circuits
  useEffect(() => {
    const fetchInitialCircuits = async () => {
      try {
        const page = await fetchImporterCircuits(0, PAGE_SIZE);
        applyCounts(page);
        const circuits = page.circuits ?? [];
        setCircuits(circuits);
        setResults(
          circuits.map((c) => ({
            circuitId: c.id,
            title: c.title,
            status: "pending",
          })),
        );
        setHasMore(circuits.length === PAGE_SIZE);
      } catch (error) {
        console.error("Failed to fetch circuits:", error);
      } finally {
        setIsLoading(false);
      }
    };

    fetchInitialCircuits();
  }, []);

  // Load more circuits
  const loadMoreCircuits = async () => {
    if (isLoadingMore || !hasMore) return;

    setIsLoadingMore(true);
    try {
      const page = await fetchImporterCircuits(circuits.length, PAGE_SIZE);
      const newCircuits = page.circuits ?? [];
      setCircuits((prev) => [...prev, ...newCircuits]);
      setResults((prev) => [
        ...prev,
        ...newCircuits.map((c) => ({
          circuitId: c.id,
          title: c.title,
          status: "pending" as const,
        })),
      ]);
      setHasMore(newCircuits.length === PAGE_SIZE);
    } catch (error) {
      console.error("Failed to load more circuits:", error);
    } finally {
      setIsLoadingMore(false);
    }
  };

  const processCircuit = async (
    circuit: Circuit,
    index: number,
  ): Promise<"success" | "error"> => {
    // Update status to processing
    setResults((prev) =>
      prev.map((r, i) => (i === index ? { ...r, status: "processing" } : r)),
    );

    try {
      // The original upload, to check it before rendering
      const raw_sexpr = await getCircuitSource(circuit.id).catch(() => {
        throw new Error("Failed to load circuit data");
      });

      // Validate the circuit data is a valid KiCad S-expression
      const trimmedData = raw_sexpr.trim();

      // Check if it starts with HTML (corrupted data)
      if (
        trimmedData.startsWith("<!DOCTYPE") ||
        trimmedData.startsWith("<html") ||
        trimmedData.startsWith("<?xml")
      ) {
        throw new Error(
          "Circuit contains corrupted data (HTML/XML instead of schematic)",
        );
      }

      // Check if it starts with a valid S-expression
      if (
        !trimmedData.startsWith("(kicad_sch") &&
        !trimmedData.startsWith("(")
      ) {
        throw new Error("Circuit data is not a valid KiCad S-expression");
      }

      // Get KiCanvas containers for light and dark modes
      if (!lightContainerRef.current || !darkContainerRef.current) {
        throw new Error(
          "KiCanvas containers not found - viewers may not have loaded",
        );
      }

      // Capture thumbnails from both containers
      let thumbnailResult;
      try {
        thumbnailResult = await captureThumbnails(
          lightContainerRef.current,
          darkContainerRef.current,
        );
      } catch (captureError: any) {
        // Check if it's a KiCanvas parsing error
        if (captureError.message?.includes("Unexpected character")) {
          throw new Error(
            "KiCanvas failed to parse circuit data - data may be corrupted",
          );
        }
        throw captureError;
      }

      if (!thumbnailResult.light || !thumbnailResult.dark) {
        throw new Error("Failed to capture thumbnails");
      }

      // Upload thumbnails via admin API
      const result = await uploadRegeneratedThumbnails(
        circuit,
        thumbnailResult.light,
        thumbnailResult.dark,
      );

      // Update status to success
      setResults((prev) =>
        prev.map((r, i) =>
          i === index
            ? {
                ...r,
                status: "success",
                lightUrl: result.lightUrl,
                darkUrl: result.darkUrl,
              }
            : r,
        ),
      );

      // Update circuit state with new thumbnail URLs and version
      setCircuits((prev) =>
        prev.map((c, i) =>
          i === index
            ? {
                ...c,
                thumbnail_light_url: result.lightUrl,
                thumbnail_dark_url: result.darkUrl,
                thumbnail_version: result.version,
              }
            : c,
        ),
      );

      return "success";
    } catch (error: any) {
      console.error(`Error processing circuit ${circuit.id}:`, error);
      setResults((prev) =>
        prev.map((r, i) =>
          i === index
            ? {
                ...r,
                status: "error",
                error: error.message || "Unknown error",
              }
            : r,
        ),
      );
      return "error";
    }
  };

  const startBatchProcessing = async () => {
    const circuitsToProcess =
      selectedCircuits.size > 0
        ? circuits.filter((c) => selectedCircuits.has(c.id))
        : circuits;

    if (circuitsToProcess.length === 0) {
      alert("Please select circuits to process");
      return;
    }

    setIsProcessing(true);
    setCurrentIndex(0);

    let processed = 0;
    let successCount = 0;
    let errorCount = 0;

    for (let i = 0; i < circuits.length; i++) {
      if (selectedCircuits.size > 0 && !selectedCircuits.has(circuits[i].id)) {
        continue; // Skip unselected circuits
      }
      setCurrentIndex(i);
      const status = await processCircuit(circuits[i], i);
      processed++;

      // Track results from return value
      if (status === "success") successCount++;
      if (status === "error") errorCount++;
    }

    setIsProcessing(false);
    alert(
      `Processing complete!\n✅ Success: ${successCount}\n❌ Failed: ${errorCount}\n📊 Total: ${processed}`,
    );

    // Refresh thumbnail statistics
    await fetchThumbnailStats();
  };

  const startProcessAllWithoutThumbnails = async () => {
    const isAllMode = forceRegenMode === "all";
    const confirmMessage = isAllMode
      ? "This will process ALL circuits from the database and regenerate thumbnails. This may take a very long time. Continue?"
      : "This will process ALL circuits without thumbnails from the database. This may take a long time. Continue?";

    if (!confirm(confirmMessage)) {
      return;
    }

    setIsProcessing(true);

    try {
      // Fetch every matching circuit, a page at a time
      const allCircuits: Circuit[] = [];
      const batchSize = 1000;
      for (let offset = 0; ; offset += batchSize) {
        let page: ImporterCircuitsPage;
        try {
          page = await fetchImporterCircuits(offset, batchSize, !isAllMode);
        } catch (error) {
          console.error("Error fetching circuits:", error);
          alert("Failed to fetch circuits");
          return;
        }
        allCircuits.push(...page.circuits);
        if (page.circuits.length < batchSize) break;
      }

      if (allCircuits.length === 0) {
        alert("No circuits found!");
        setIsProcessing(false);
        return;
      }

      alert(
        `Found ${allCircuits.length} circuits ${isAllMode ? "" : "without thumbnails"}. Starting processing...`,
      );

      // Process each circuit
      let successCount = 0;
      let errorCount = 0;

      for (let i = 0; i < allCircuits.length; i++) {
        const circuit = allCircuits[i];

        // Update current index for UI
        setCurrentIndex(i);

        // Add to results if not already there
        setResults((prev) => {
          const exists = prev.find((r) => r.circuitId === circuit.id);
          if (exists) return prev;
          return [
            ...prev,
            {
              circuitId: circuit.id,
              title: circuit.title,
              status: "pending",
            },
          ];
        });

        // Find the index in results
        const resultIndex = i;

        // Update status to processing
        setResults((prev) =>
          prev.map((r, idx) =>
            r.circuitId === circuit.id ? { ...r, status: "processing" } : r,
          ),
        );

        try {
          // The original upload, to check it before rendering
          const raw_sexpr = await getCircuitSource(circuit.id).catch(() => {
            throw new Error("Failed to load circuit data");
          });

          // Add to circuits state temporarily for KiCanvas rendering
          setCircuits((prev) => {
            const exists = prev.find((c) => c.id === circuit.id);
            if (exists) return prev;
            return [
              ...prev,
              { ...circuit, thumbnail_light_url: null, thumbnail_dark_url: null },
            ];
          });

          // Validate the circuit data
          const trimmedData = raw_sexpr.trim();
          if (
            trimmedData.startsWith("<!DOCTYPE") ||
            trimmedData.startsWith("<html") ||
            trimmedData.startsWith("<?xml")
          ) {
            throw new Error(
              "Circuit contains corrupted data (HTML/XML instead of schematic)",
            );
          }
          if (
            !trimmedData.startsWith("(kicad_sch") &&
            !trimmedData.startsWith("(")
          ) {
            throw new Error("Circuit data is not a valid KiCad S-expression");
          }

          // Get KiCanvas containers for light and dark modes
          if (!lightContainerRef.current || !darkContainerRef.current) {
            throw new Error("KiCanvas containers not found");
          }

          // Capture thumbnails from both containers
          const thumbnailResult = await captureThumbnails(
            lightContainerRef.current,
            darkContainerRef.current,
          );

          if (!thumbnailResult.light || !thumbnailResult.dark) {
            throw new Error("Failed to capture thumbnails");
          }

          // Upload thumbnails
          const result = await uploadRegeneratedThumbnails(
            circuit,
            thumbnailResult.light,
            thumbnailResult.dark,
          );

          // Update status to success
          setResults((prev) =>
            prev.map((r) =>
              r.circuitId === circuit.id
                ? {
                    ...r,
                    status: "success",
                    lightUrl: result.lightUrl,
                    darkUrl: result.darkUrl,
                  }
                : r,
            ),
          );

          successCount++;
        } catch (error: any) {
          console.error(`Error processing circuit ${circuit.id}:`, error);
          setResults((prev) =>
            prev.map((r) =>
              r.circuitId === circuit.id
                ? {
                    ...r,
                    status: "error",
                    error: error.message || "Unknown error",
                  }
                : r,
            ),
          );
          errorCount++;
        }
      }

      alert(
        `Processing complete!\nSuccess: ${successCount}\nFailed: ${errorCount}`,
      );

      // Refresh thumbnail statistics
      await fetchThumbnailStats();
    } catch (error: any) {
      console.error("Error in batch processing:", error);
      alert(`Error: ${error.message}`);
    } finally {
      setIsProcessing(false);
    }
  };

  const toggleSelectAll = () => {
    if (selectedCircuits.size === circuits.length) {
      setSelectedCircuits(new Set());
    } else {
      setSelectedCircuits(new Set(circuits.map((c) => c.id)));
    }
  };

  const toggleSelectWithoutThumbnails = () => {
    const withoutThumbnails = circuits.filter(
      (c) => !c.thumbnail_light_url || !c.thumbnail_dark_url,
    );
    setSelectedCircuits(new Set(withoutThumbnails.map((c) => c.id)));
  };

  const toggleSelectCircuit = (circuitId: string) => {
    const newSelected = new Set(selectedCircuits);
    if (newSelected.has(circuitId)) {
      newSelected.delete(circuitId);
    } else {
      newSelected.add(circuitId);
    }
    setSelectedCircuits(newSelected);
  };

  const handleDeleteAllThumbnails = async () => {
    if (
      !confirm(
        "⚠️ WARNING: This will delete ALL thumbnails from circuitsnips-importer circuits.\n\n" +
          "This action will:\n" +
          "• Delete all thumbnail files from storage\n" +
          "• Reset all thumbnail URLs to null in the database\n\n" +
          "This cannot be undone. Are you sure you want to continue?",
      )
    ) {
      return;
    }

    setIsDeletingAll(true);

    try {
      const response = await fetch("/api/admin/delete-all-thumbnails", {
        method: "DELETE",
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to delete thumbnails");
      }

      const result = await response.json();
      alert(
        `✅ Successfully deleted all thumbnails!\n\n` +
          `Circuits updated: ${result.circuitsUpdated}\n` +
          `Files deleted: ${result.filesDeleted}\n` +
          `Files failed: ${result.filesFailed || 0}`,
      );

      // Refresh the page to reload circuits and stats
      window.location.reload();
    } catch (error: any) {
      console.error("Error deleting all thumbnails:", error);
      alert(`Error: ${error.message}`);
    } finally {
      setIsDeletingAll(false);
    }
  };

  if (isLoading) {
    return (
      <div className="text-center py-12">
        <Loader className="w-8 h-8 animate-spin mx-auto mb-4 text-primary" />
        <p className="text-muted-foreground">Loading circuits...</p>
      </div>
    );
  }

  if (circuits.length === 0) {
    return (
      <div className="text-center py-12 bg-card border rounded-lg">
        <CheckCircle className="w-12 h-12 mx-auto mb-4 text-wire" />
        <h3 className="text-lg font-semibold mb-2">No circuits found</h3>
        <p className="text-muted-foreground">
          No circuits found from circuitsnips-importer user.
        </p>
      </div>
    );
  }

  const successCount = results.filter((r) => r.status === "success").length;
  const errorCount = results.filter((r) => r.status === "error").length;
  const pendingCount = results.filter((r) => r.status === "pending").length;
  // Use database counts for accurate statistics (not just loaded circuits)
  const withThumbnails = withThumbnailsCount;
  const withoutThumbnails = withoutThumbnailsCount;

  return (
    <div className="space-y-6">
      {/* Stats Card */}
      <div className="bg-card border rounded-lg p-6">
        <h2 className="text-2xl font-bold mb-4">Thumbnail Regeneration</h2>
        <p className="text-sm text-muted-foreground mb-6">
          {totalCount > 0
            ? `Loaded ${circuits.length} of ${totalCount} circuits from @circuitsnips-importer`
            : "Showing all circuits from @circuitsnips-importer"}
        </p>

        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mb-6">
          <div>
            <p className="text-sm text-muted-foreground">Total</p>
            <p className="text-2xl font-bold">
              {totalCount || circuits.length}
            </p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">With Thumbnails</p>
            <p className="text-2xl font-bold text-blue-500">{withThumbnails}</p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Missing</p>
            <p className="text-2xl font-bold text-orange-500">
              {withoutThumbnails}
            </p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Pending</p>
            <p className="text-2xl font-bold text-yellow-500">{pendingCount}</p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Success</p>
            <p className="text-2xl font-bold text-wire">{successCount}</p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Failed</p>
            <p className="text-2xl font-bold text-red-500">{errorCount}</p>
          </div>
        </div>

        {/* Selection Controls */}
        <div className="space-y-3 mb-4">
          <div className="flex items-center gap-3 p-3 bg-muted/30 rounded-md border">
            <input
              type="checkbox"
              checked={
                selectedCircuits.size === circuits.length && circuits.length > 0
              }
              onChange={toggleSelectAll}
              className="w-5 h-5 rounded border-2 border-primary cursor-pointer"
            />
            <span className="font-medium">
              {selectedCircuits.size === 0
                ? "Select All"
                : `${selectedCircuits.size} of ${circuits.length} selected`}
            </span>
          </div>

          <div className="flex gap-2">
            <button
              onClick={toggleSelectAll}
              className="px-4 py-2 text-sm border rounded-md hover:bg-muted/50 transition-colors"
            >
              Select All
            </button>
            <button
              onClick={toggleSelectWithoutThumbnails}
              className="px-4 py-2 text-sm border rounded-md hover:bg-muted/50 transition-colors bg-orange-500/10 border-orange-500/50 text-orange-600 dark:text-orange-400"
            >
              Select Without Thumbnails ({withoutThumbnails})
            </button>
            <button
              onClick={() => setSelectedCircuits(new Set())}
              className="px-4 py-2 text-sm border rounded-md hover:bg-muted/50 transition-colors"
            >
              Clear Selection
            </button>
          </div>
        </div>

        <div className="space-y-3">
          {/* Delete All Thumbnails Button */}
          <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 rounded-lg p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1">
                <h3 className="font-semibold text-red-600 dark:text-red-400 mb-1 flex items-center gap-2">
                  <Trash2 className="w-4 h-4" />
                  Danger Zone: Delete All Thumbnails
                </h3>
                <p className="text-xs text-red-600/80 dark:text-red-400/80">
                  This will permanently delete all thumbnails from{" "}
                  <strong>@circuitsnips-importer</strong> circuits only and
                  reset their database entries. Use this to start fresh before
                  regenerating.
                </p>
              </div>
              <button
                onClick={handleDeleteAllThumbnails}
                disabled={isProcessing || isDeletingAll}
                className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-md font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 flex-shrink-0"
              >
                {isDeletingAll ? (
                  <>
                    <Loader className="w-4 h-4 animate-spin" />
                    Deleting...
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    Delete All
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Force Regeneration Mode Toggle */}
          <div className="bg-muted/30 rounded-lg p-4 border">
            <div className="flex items-center justify-between mb-2">
              <span className="font-medium text-sm">
                Force Regeneration Mode:
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => setForceRegenMode("without")}
                  disabled={isProcessing}
                  className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors ${
                    forceRegenMode === "without"
                      ? "bg-orange-600 text-white"
                      : "bg-muted border hover:bg-muted/80"
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  Without Thumbnails Only
                </button>
                <button
                  onClick={() => setForceRegenMode("all")}
                  disabled={isProcessing}
                  className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors ${
                    forceRegenMode === "all"
                      ? "bg-red-600 text-white"
                      : "bg-muted border hover:bg-muted/80"
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  All Circuits
                </button>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {forceRegenMode === "without"
                ? "Only process circuits that are missing thumbnails"
                : "Force regenerate thumbnails for ALL circuits (including those that already have thumbnails)"}
            </p>
          </div>

          <button
            onClick={startProcessAllWithoutThumbnails}
            disabled={isProcessing}
            className={`w-full px-6 py-3 text-white rounded-md font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 ${
              forceRegenMode === "all"
                ? "bg-red-600 hover:bg-red-700"
                : "bg-orange-600 hover:bg-orange-700"
            }`}
          >
            {isProcessing ? (
              <>
                <Loader className="w-5 h-5 animate-spin" />
                Processing {currentIndex + 1}...
              </>
            ) : (
              <>
                <AlertTriangle className="w-5 h-5" />
                {forceRegenMode === "all"
                  ? `Force Regenerate ALL Circuits (${totalCount} from Database)`
                  : `Process Circuits Without Thumbnails (${withoutThumbnails} from Database)`}
              </>
            )}
          </button>

          <div className="text-center text-xs text-muted-foreground">
            OR process only loaded circuits below:
          </div>

          <button
            onClick={startBatchProcessing}
            disabled={isProcessing}
            className="w-full px-6 py-3 bg-primary text-primary-foreground rounded-md font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isProcessing
              ? `Processing ${currentIndex + 1} of ${circuits.length}...`
              : selectedCircuits.size > 0
                ? `Process ${selectedCircuits.size} Selected Circuit${selectedCircuits.size > 1 ? "s" : ""} (Loaded Only)`
                : `Process All ${circuits.length} Loaded Circuits`}
          </button>
        </div>
      </div>

      {/* Progress List */}
      <div className="bg-card border rounded-lg p-6">
        <h3 className="text-lg font-semibold mb-4">Processing Queue</h3>

        <div className="space-y-2 max-h-[500px] overflow-y-auto">
          {results.map((result, index) => {
            // Find the matching circuit by ID instead of using index
            const circuit = circuits.find((c) => c.id === result.circuitId);

            return (
              <div key={result.circuitId} className="space-y-0">
                <div
                  className={`flex items-center gap-3 p-3 rounded-md border ${
                    index === currentIndex && isProcessing
                      ? "bg-primary/10 border-primary"
                      : ""
                  }`}
                >
                  {/* Checkbox */}
                  <input
                    type="checkbox"
                    checked={selectedCircuits.has(result.circuitId)}
                    onChange={() => toggleSelectCircuit(result.circuitId)}
                    disabled={isProcessing}
                    className="w-5 h-5 rounded border-2 border-primary cursor-pointer flex-shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                  />

                  {/* Status Icon */}
                  <div className="flex-shrink-0">
                    {result.status === "pending" && (
                      <div className="w-5 h-5 rounded-full border-2 border-muted" />
                    )}
                    {result.status === "processing" && (
                      <Loader className="w-5 h-5 animate-spin text-primary" />
                    )}
                    {result.status === "success" && (
                      <CheckCircle className="w-5 h-5 text-wire" />
                    )}
                    {result.status === "error" && (
                      <XCircle className="w-5 h-5 text-red-500" />
                    )}
                  </div>

                  {/* Title, Error, and Thumbnail Status */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="font-medium truncate">{result.title}</p>
                      {circuit &&
                      circuit.thumbnail_light_url &&
                      circuit.thumbnail_dark_url ? (
                        <span className="px-2 py-0.5 text-xs bg-blue-500/10 text-blue-500 rounded flex-shrink-0">
                          Has Thumbnails{" "}
                          {circuit.thumbnail_version
                            ? `(v${circuit.thumbnail_version})`
                            : ""}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 text-xs bg-orange-500/10 text-orange-500 rounded flex-shrink-0">
                          Missing
                        </span>
                      )}
                    </div>
                    {result.error && (
                      <p className="text-xs text-red-500 mt-1">
                        {result.error}
                      </p>
                    )}
                  </div>

                  {/* Actions and Index */}
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {/* View Thumbnail buttons - only show if thumbnails exist */}
                    {circuit &&
                      circuit.thumbnail_light_url &&
                      circuit.thumbnail_dark_url && (
                        <>
                          <a
                            href={circuit.thumbnail_light_url || ""}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 text-xs border rounded hover:bg-background transition-colors bg-amber-500/10 border-amber-500/50 text-amber-600 dark:text-amber-400"
                            title="View light mode thumbnail"
                          >
                            Light
                          </a>
                          <a
                            href={circuit.thumbnail_dark_url || ""}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 text-xs border rounded hover:bg-background transition-colors bg-slate-500/10 border-slate-500/50 text-slate-600 dark:text-slate-400"
                            title="View dark mode thumbnail"
                          >
                            Dark
                          </a>
                        </>
                      )}

                    {/* Go to Circuit link */}
                    {circuit && (
                      <a
                        href={`/circuit/${circuit.slug}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2 py-1 text-xs border rounded hover:bg-background transition-colors"
                        title="Open circuit page in new tab"
                      >
                        Go to Circuit
                      </a>
                    )}

                    <button
                      onClick={() =>
                        setPreviewCircuitId(
                          previewCircuitId === result.circuitId
                            ? null
                            : result.circuitId,
                        )
                      }
                      disabled={isProcessing}
                      className="px-2 py-1 text-xs border rounded hover:bg-background transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {previewCircuitId === result.circuitId
                        ? "Hide"
                        : "Preview"}
                    </button>
                    <span className="text-sm text-muted-foreground">
                      {index + 1}/{results.length}
                    </span>
                  </div>
                </div>

                {/* Preview Panel */}
                {previewCircuitId === result.circuitId && circuit && (
                  <div className="mt-3 p-4 border-t bg-muted/20">
                    <h4 className="text-sm font-semibold mb-2">
                      Circuit Preview
                    </h4>
                    <KiCanvasCard
                      slug={circuit.slug}
                      controls="full"
                      height="400px"
                    />
                    <p className="text-xs text-muted-foreground mt-2">
                      This is the same view that will be captured for the
                      thumbnail.
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Load More Button */}
        {hasMore && !isProcessing && (
          <div className="mt-4 text-center">
            <button
              onClick={loadMoreCircuits}
              disabled={isLoadingMore}
              className="px-6 py-3 bg-muted border rounded-md hover:bg-muted/80 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isLoadingMore ? (
                <>
                  <Loader className="w-4 h-4 animate-spin inline mr-2" />
                  Loading...
                </>
              ) : (
                `Load More (${totalCount - circuits.length} remaining)`
              )}
            </button>
          </div>
        )}
      </div>

      {/* Hidden KiCanvas Renderers - Two canvases for light and dark themes */}
      {isProcessing && currentIndex < circuits.length && (
        <div
          className="fixed -top-[9999px] -left-[9999px] opacity-0 pointer-events-none"
          style={{ width: "1600px", height: "600px" }}
        >
          {/* Light Mode Canvas */}
          <div
            ref={lightContainerRef}
            style={{ width: "800px", height: "600px", display: "inline-block" }}
          >
            <KiCanvas
              key={`light-${circuits[currentIndex].slug}`}
              slug={circuits[currentIndex].slug}
              theme="kicad"
              controls="none"
              height="100%"
              width="100%"
            />
          </div>
          {/* Dark Mode Canvas */}
          <div
            ref={darkContainerRef}
            style={{ width: "800px", height: "600px", display: "inline-block" }}
          >
            <KiCanvas
              key={`dark-${circuits[currentIndex].slug}`}
              slug={circuits[currentIndex].slug}
              theme="witchhazel"
              controls="none"
              height="100%"
              width="100%"
            />
          </div>
        </div>
      )}
    </div>
  );
}
