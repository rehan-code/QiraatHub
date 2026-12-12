"use client";

import { useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef, memo } from "react";
import "./styles.css";
import { FaSpinner, FaSun, FaMoon, FaCog } from "react-icons/fa";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { BookOpen, Search, Check, Mic, MicOff, X } from "lucide-react";
import { allSurahs, SurahInfo } from "@/app/lib/surah-definitions";
import { cn } from "@/lib/utils";
import { normalizeArabicWord } from "./recitation/arabic";
import { buildRecitationIndex, type RecitationIndex } from "./recitation/indexer";
import {
  useRecitationFollower,
  type FollowerSnapshot,
} from "./recitation/useRecitationFollower";
import { isRecordingAvailable } from "./recitation/sessionRecorder";
import { FollowScroller, followScrollTarget } from "./recitation/followScroll";
import {
  readRecordingConsent,
  writeRecordingConsent,
  type RecordingConsent,
} from "./recitation/recordingConsent";

interface PageContent {
  html_content: string;
  notes_content?: string;
}

interface QuranData {
  [pageNumber: string]: PageContent;
}

type ParsedWord =
  | { kind: "word"; text: string; isRed: boolean; ayahClass: string }
  | { kind: "marker"; text: string };

type ParsedLine =
  | { kind: "surah_header"; surahNumber: number }
  | { kind: "basmallah" }
  | {
      kind: "quran_line";
      lineNumber: string | null;
      pageNumber: string | null;
      firstWordId: string | null;
      lastWordId: string | null;
      lineId: string | null;
      isCentered: boolean;
      words: ParsedWord[];
    };

interface ParsedNote {
  redText: string;
  trailingText: string;
}

function parseQuranHtml(html: string): ParsedLine[] {
  if (typeof window === "undefined" || !html) return [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div id="root">${html}</div>`, "text/html");
  const root = doc.getElementById("root");
  if (!root) return [];

  const lines: ParsedLine[] = [];
  for (const child of Array.from(root.children)) {
    if (child.classList.contains("surah-name")) {
      const span = child.querySelector(".surah-name-v4");
      const match = span?.textContent?.match(/surah(\d+)/);
      const surahNumber = match ? parseInt(match[1], 10) : 0;
      lines.push({ kind: "surah_header", surahNumber });
    } else if (child.classList.contains("bismillah")) {
      lines.push({ kind: "basmallah" });
    } else if (child.tagName.toLowerCase() === "p" && child.classList.contains("quran-line")) {
      const isCentered = child.classList.contains("justify-center");
      const words: ParsedWord[] = [];
      for (const el of Array.from(child.children)) {
        if (el.classList.contains("word")) {
          const textEl = el.querySelector(".text");
          const ayahClass = Array.from(el.classList).find((c) => c.startsWith("ayah-")) || "";
          const innerStyle = textEl?.getAttribute("style") || "";
          const outerStyle = el.getAttribute("style") || "";
          const isRed = /color\s*:\s*red/i.test(innerStyle) || /color\s*:\s*red/i.test(outerStyle);
          words.push({
            kind: "word",
            text: textEl?.textContent || "",
            isRed,
            ayahClass,
          });
        } else if (el.classList.contains("arabic-num-marker")) {
          words.push({ kind: "marker", text: el.textContent || "" });
        }
      }
      lines.push({
        kind: "quran_line",
        lineNumber: child.getAttribute("data-line"),
        pageNumber: child.getAttribute("data-pag") || child.getAttribute("data-page"),
        firstWordId: child.getAttribute("data-first-word-id"),
        lastWordId: child.getAttribute("data-last-word-id"),
        lineId: child.getAttribute("id"),
        isCentered,
        words,
      });
    }
  }
  return lines;
}

function parseQuranNotes(html: string): ParsedNote[] {
  if (typeof window === "undefined" || !html) return [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<ul id="root">${html}</ul>`, "text/html");
  const root = doc.getElementById("root");
  if (!root) return [];

  const notes: ParsedNote[] = [];
  for (const li of Array.from(root.children)) {
    const redSpan = li.querySelector("span");
    const redText = redSpan?.textContent || "";
    const fullText = li.textContent || "";
    const trailingText = fullText.slice(redText.length);
    notes.push({ redText, trailingText });
  }
  return notes;
}

/**
 * The surah-name font draws the name as a `liga` substitution of the literal
 * text "surah019"; its individual letters are blank zero-width glyphs. WebKit
 * only forms ligatures within a single text node, so the name must be one
 * interpolation — `surah{n}` would emit two nodes and render as nothing in
 * Safari.
 */
function SurahHeader({ surahNumber }: { surahNumber: number }) {
  return (
    <div className="surah-name">
      <div className="quran-icon surah-header text-center flex justify-center">header</div>
      <div className="surah-icon text-center flex justify-center">
        <span className="surah-name-v4 me-2">{`surah${surahNumber.toString().padStart(3, "0")}`}</span>
        <span className="surah-name-v4">surah-icon</span>
      </div>
    </div>
  );
}

function Basmallah() {
  return <div className="bismillah text-center flex justify-center"> ﷽</div>;
}

interface QuranLineProps {
  line: Extract<ParsedLine, { kind: "quran_line" }>;
  /** Recited-ayah highlight range clipped to this line (span ids), or null. */
  hlStart: number | null;
  hlEnd: number | null;
  hlWord: number | null;
  /** Position is the last known one while recognition re-locates: dim it. */
  hlHolding: boolean;
}

/**
 * One mushaf line. Span ids are assigned the way the source data numbers
 * them: sequentially from data-first-word-id across words and ayah markers,
 * skipping spans that hold only waqf marks — mirroring the recitation
 * indexer so highlight id ranges line up exactly.
 */
const QuranLine = memo(function QuranLine({
  line,
  hlStart,
  hlEnd,
  hlWord,
  hlHolding,
}: QuranLineProps) {
  const alignmentClass = line.isCentered
    ? "text-center flex justify-center"
    : "flex justify-between";
  let nextId = line.firstWordId ? parseInt(line.firstWordId, 10) : null;
  return (
    <p
      className={`quran-line ${alignmentClass}`}
      data-pag={line.pageNumber ?? undefined}
      data-line={line.lineNumber ?? undefined}
      data-first-word-id={line.firstWordId ?? undefined}
      data-last-word-id={line.lastWordId ?? undefined}
      id={line.lineId ?? undefined}
    >
      {line.words.map((wordData, wordIndex) => {
        let spanId: number | null = null;
        if (nextId !== null) {
          if (wordData.kind === "marker" || normalizeArabicWord(wordData.text)) {
            spanId = nextId;
            nextId++;
          }
        }
        const inAyah =
          spanId !== null && hlStart !== null && hlEnd !== null &&
          spanId >= hlStart && spanId <= hlEnd;
        const isCurrent = spanId !== null && hlWord !== null && spanId === hlWord;
        if (wordData.kind === "marker") {
          return (
            <span
              key={wordIndex}
              className={cn(
                "arabic-num-marker",
                inAyah && "recited-ayah",
                inAyah && hlHolding && "recited-holding"
              )}
              data-wid={spanId ?? undefined}
            >
              {wordData.text}
            </span>
          );
        }
        return (
          <span
            key={wordIndex}
            className={cn(
              "word",
              wordData.ayahClass,
              inAyah && "recited-ayah",
              isCurrent && "recited-word",
              inAyah && hlHolding && "recited-holding"
            )}
            data-wid={spanId ?? undefined}
          >
            <span
              className="text"
              style={wordData.isRed ? { color: "red" } : undefined}
            >
              {wordData.text}
            </span>
          </span>
        );
      })}
    </p>
  );
});

function ListeningPill({
  snapshot,
  onStop,
  onDismissError,
  onStopSharing,
}: {
  snapshot: FollowerSnapshot;
  onStop: () => void;
  onDismissError: () => void;
  onStopSharing: () => void;
}) {
  if (snapshot.status === "idle") return null;

  if (snapshot.status === "error") {
    return (
      <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 max-w-[92vw]">
        <div className="flex items-center gap-3 rounded-full bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-200 shadow-lg px-4 py-2 text-sm">
          <span>{snapshot.error}</span>
          <button
            onClick={onDismissError}
            className="shrink-0 rounded-full p-1 hover:bg-red-100 dark:hover:bg-red-900"
            aria-label="Dismiss"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  }

  const locked = snapshot.phase === "locked" && snapshot.surah !== null;
  const surahName = locked
    ? allSurahs[(snapshot.surah as number) - 1]?.name ?? `Surah ${snapshot.surah}`
    : null;

  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 max-w-[92vw]">
      <div className="flex items-center gap-3 rounded-full bg-white/95 dark:bg-gray-800/95 backdrop-blur border shadow-lg px-4 py-2">
        <span className="relative flex h-3 w-3 shrink-0">
          <span
            className={cn(
              "animate-ping absolute inline-flex h-full w-full rounded-full opacity-60",
              locked ? "bg-green-500" : "bg-red-400"
            )}
          />
          <span
            className={cn(
              "relative inline-flex rounded-full h-3 w-3",
              locked ? "bg-green-500" : "bg-red-500"
            )}
          />
        </span>
        <div className="flex flex-col min-w-0">
          <span className="text-sm font-medium text-gray-900 dark:text-gray-100 whitespace-nowrap">
            {snapshot.status === "preparing"
              ? "Preparing…"
              : locked
                ? `${surahName} · Ayah ${snapshot.ayah}`
                : !snapshot.micActive
                  ? "Waiting for microphone…"
                  : "Listening — recite to locate…"}
          </span>
          {snapshot.tail && (
            <span
              dir="rtl"
              className="text-xs text-gray-500 dark:text-gray-400 truncate max-w-[16rem]"
            >
              {snapshot.tail}
            </span>
          )}
          {snapshot.recording && (
            <span className="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
              Sharing this session ·{" "}
              <button
                onClick={onStopSharing}
                className="underline underline-offset-2 hover:text-gray-800 dark:hover:text-gray-100"
              >
                Stop sharing
              </button>
            </span>
          )}
        </div>
        <button
          onClick={onStop}
          className="shrink-0 rounded-full p-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300"
          aria-label="Stop listening"
          title="Stop listening"
        >
          <MicOff className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

export default function QuranReader() {
  const [quranData, setQuranData] = useState<QuranData>({});
  const [loading, setLoading] = useState(true);
  const [qiraat, setQiraat] = useState("hafs");
  const [font, setFont] = useState("-me-quran");
  const [pageNumber, setPageNumber] = useState(1);
  const [isDarkMode, setIsDarkMode] = useState(false);
  const [selectedSurah, setSelectedSurah] = useState<SurahInfo>(allSurahs[0]);
  const [surahSelectorOpen, setSurahSelectorOpen] = useState(false);

  const colorThemes = {
    cream: { light: '#fdfdfa', dark: '#1a1a1a' },
    parchment: { light: '#f8f0da', dark: '#2a2118' },
    white: { light: '#ffffff', dark: '#1e1e2c' },
    grey: { light: '#f0f4f8', dark: '#192231' },
  };

  type ColorThemeName = keyof typeof colorThemes;

  const [colorTheme, setColorTheme] = useState<ColorThemeName>("cream");
  const [border, setBorder] = useState("green");
  const totalPages = 604; // Standard total pages in a Mushaf

  const backgroundColor = colorThemes[colorTheme][isDarkMode ? 'dark' : 'light'];

  useEffect(() => {
    async function fetchQuranData() {
      setLoading(true);
      try {
        const response = await fetch(
          `/api/quran?qiraat=${qiraat}&font=${font == "-me-quran" ? "" : font}`
        );
        if (!response.ok) {
          const errorData = await response.json();
          throw new Error(errorData.error || "Failed to fetch Quran data");
        }
        const data = await response.json();
        setQuranData(data.pages || {});
      } catch (error) {
        console.error("Fetch error:", error);
        setQuranData({});
      } finally {
        setLoading(false);
      }
    }
    fetchQuranData();
  }, [qiraat, font]);

  const pageContent = quranData[pageNumber] ? quranData[pageNumber] : null;

  const parsedLines = useMemo(
    () => (pageContent ? parseQuranHtml(pageContent.html_content) : []),
    [pageContent]
  );
  const parsedNotes = useMemo(
    () => (pageContent?.notes_content ? parseQuranNotes(pageContent.notes_content) : []),
    [pageContent]
  );

  // --- Recitation follow-along (listen & jump to the recited ayah) ---
  const [listenRequested, setListenRequested] = useState(false);
  const [recitationIndex, setRecitationIndex] = useState<RecitationIndex | null>(null);

  // Build the index lazily on first use and rebuild when the mushaf data
  // (qiraat/font) changes, so matching always follows the displayed text.
  useEffect(() => {
    setRecitationIndex(null);
    if (!listenRequested || loading || Object.keys(quranData).length === 0) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!cancelled) setRecitationIndex(buildRecitationIndex(quranData));
    }, 50);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [listenRequested, quranData, loading]);

  // Mirrors pageNumber for callbacks and effects that must not re-run on it.
  const pageNumberRef = useRef(pageNumber);
  pageNumberRef.current = pageNumber;

  const {
    snapshot,
    listening,
    start: startListening,
    stop: stopListening,
    stopSharing,
    logEvent,
  } = useRecitationFollower(recitationIndex, () => ({
    qiraat,
    font,
    page: pageNumberRef.current,
  }));

  // Sharing recordings is opt-in, asked once per browser, and only offered
  // when the server has private storage for them.
  const [recordingAvailable, setRecordingAvailable] = useState(false);
  const [recordingConsent, setRecordingConsent] = useState<RecordingConsent | null>(null);
  const [consentPromptOpen, setConsentPromptOpen] = useState(false);
  // Dismissed without an answer: not asked again until the next visit.
  const [consentPromptDismissed, setConsentPromptDismissed] = useState(false);

  useEffect(() => {
    setRecordingConsent(readRecordingConsent());
    let cancelled = false;
    void isRecordingAvailable().then((available) => {
      if (!cancelled) setRecordingAvailable(available);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const chooseRecordingConsent = useCallback(
    (choice: RecordingConsent) => {
      writeRecordingConsent(choice);
      setRecordingConsent(choice);
      if (choice === "declined") stopSharing();
    },
    [stopSharing]
  );

  const toggleListening = useCallback(() => {
    if (listening) {
      stopListening();
      return;
    }
    // Start indexing now so the reader is ready by the time they answer.
    setListenRequested(true);
    if (recordingAvailable && recordingConsent === null && !consentPromptDismissed) {
      setConsentPromptOpen(true);
      return;
    }
    startListening({ record: recordingAvailable && recordingConsent === "granted" });
  }, [
    listening,
    recordingAvailable,
    recordingConsent,
    consentPromptDismissed,
    startListening,
    stopListening,
  ]);

  /**
   * Answer from the first-use prompt; follow-along starts either way. Starting
   * from the button click matters: Firefox's speech model download needs the
   * click's user activation.
   */
  const answerConsentPrompt = useCallback(
    (choice: RecordingConsent) => {
      setConsentPromptOpen(false);
      writeRecordingConsent(choice);
      setRecordingConsent(choice);
      startListening({ record: choice === "granted" });
    },
    [startListening]
  );

  /**
   * Escape or a click outside cancels: nothing starts (Escape grants no user
   * activation, which Firefox's model download needs), and the next press of
   * Follow along starts without asking again during this visit.
   */
  const dismissConsentPrompt = useCallback(() => {
    setConsentPromptOpen(false);
    setConsentPromptDismissed(true);
  }, []);

  // Follow the reciter's page. displayPage turns on the page's second-last
  // word so the turn lands while they are finishing the page, not after.
  // A layout effect, so the turn and its scroll (below) reach the screen in
  // the same frame.
  const followTurnRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (snapshot.phase !== "locked" || snapshot.displayPage === null) return;
    const next = snapshot.displayPage;
    if (pageNumberRef.current === next) return;
    followTurnRef.current = next;
    setPageNumber(next);
  }, [snapshot.phase, snapshot.displayPage]);

  // Record every page shown during a session, and who turned to it: a reader
  // turning pages themselves while following is the clearest sign that
  // tracking let them down.
  useEffect(() => {
    if (!listening) return;
    const by = followTurnRef.current === pageNumber ? "follow" : "user";
    followTurnRef.current = null;
    logEvent({ type: "view", page: pageNumber, by });
  }, [pageNumber, listening, logEvent]);

  const [followScroller] = useState(() => new FollowScroller());
  useEffect(() => () => followScroller.cancel(), [followScroller]);
  // Page the follow scroll last positioned for: a change means it turned.
  const followScrollPageRef = useRef<number | null>(null);

  // Keep the recited word in view as it advances, gliding so the reader
  // keeps their place. When the page turns, the scroll lands in the same
  // frame as the new page, already where tracking will hold it, so there is
  // one move and no second correction once the reader reaches the page. The
  // delayed re-check corrects for layout shifts (font loading) after a page
  // change; every call no-ops while the word is already in the band.
  useLayoutEffect(() => {
    if (snapshot.phase !== "locked" || snapshot.wordId === null || loading) {
      followScrollPageRef.current = null;
      return;
    }
    const wordId = snapshot.wordId;
    const target = () => {
      const mushaf = document.getElementById("mushaf-display");
      if (!mushaf) return null;
      // The page turned ahead of the recitation, so the recited word is still
      // on the previous page: aim for the first word of this one, which is
      // where the reader is about to continue.
      const word =
        mushaf.querySelector(`[data-wid="${wordId}"]`) ?? mushaf.querySelector("[data-wid]");
      return word ? followScrollTarget(word, mushaf) : null;
    };

    const prevPage = followScrollPageRef.current;
    followScrollPageRef.current = pageNumber;
    const turned = prevPage !== null && prevPage !== pageNumber;
    // A glide aimed at the previous page means nothing on this one.
    if (turned) followScroller.cancel();
    const now = target();
    if (now !== null) {
      if (turned) followScroller.jumpTo(now);
      else followScroller.glideTo(now);
    }
    const recheck = setTimeout(() => {
      const later = target();
      if (later !== null) followScroller.glideTo(later);
    }, 500);
    return () => clearTimeout(recheck);
  }, [snapshot.wordId, snapshot.phase, loading, pageNumber, followScroller]);

  const handleNextPage = useCallback(() => {
    setPageNumber((prev) => Math.min(prev + 1, totalPages));
  }, []);

  const handlePreviousPage = useCallback(() => {
    setPageNumber((prev) => Math.max(prev - 1, 1));
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Do not trigger on input fields
      if (e.target instanceof HTMLInputElement) {
        return;
      }
      if (e.key === "ArrowRight") {
        handlePreviousPage();
      } else if (e.key === "ArrowLeft") {
        handleNextPage();
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [handleNextPage, handlePreviousPage]);

  const handlePageInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = parseInt(e.target.value, 10);
    if (!isNaN(value) && value >= 1 && value <= totalPages) {
      setPageNumber(value);
    } else if (e.target.value === "") {
      // Allow clearing the input
    }
  };

  const handlePageInputBlur = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.value === "") {
      setPageNumber(1); // Reset to 1 if input is empty
    }
  };

  const handleQiraatChange = (value: string) => {
    setQiraat(value);
  };

  const handleFontChange = (value: string) => {
    setFont(value);
  };

  const handleSurahChange = (surah: SurahInfo) => {
    setSelectedSurah(surah);
    setSurahSelectorOpen(false);
    // Navigate to the Surah's starting page
    setPageNumber(surah.startPage);
  };

  const dynamicStyles = `
    #mushaf-display .quran-line {
      font-family: ${font === "-digital-khatt" ? "digitalkhatt" : "me_quran"} !important;
    }
  `;

  const toggleDarkMode = () => {
    setIsDarkMode(prev => !prev);
  };

  return (
    <div className={isDarkMode ? "dark" : ""}>
      <div className="flex flex-col md:flex-row h-auto bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-gray-100">
      {/* Sidebar */}
      <Card className="w-full md:w-64 md:min-h-[800px] flex flex-col shadow-lg border-0">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="h-6 w-6 text-yellow-500" />
            <h1 className="text-2xl font-bold">Quran Reader</h1>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 pt-0 md:pt-6">
          {/* Surah Selection */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Surah</label>
            <Popover open={surahSelectorOpen} onOpenChange={setSurahSelectorOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  role="combobox"
                  aria-expanded={surahSelectorOpen}
                  className="w-full justify-between text-left font-normal"
                >
                  <span className="truncate">{selectedSurah.fullName}</span>
                  <Search className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-[280px] p-0" align="start">
                <Command>
                  <CommandInput placeholder="Search Surah..." className="h-9 outline-none" />
                  <CommandList>
                    <CommandEmpty>No Surah found.</CommandEmpty>
                    <CommandGroup>
                      {allSurahs.map((surah) => (
                        <CommandItem
                          key={surah.number}
                          value={surah.fullName}
                          onSelect={() => handleSurahChange(surah)}
                          className="flex items-center justify-between"
                        >
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-muted-foreground font-mono">{surah.number}</span>
                            <span className="font-medium">{surah.name}</span>
                          </div>
                          <Check
                            className={cn(
                              "ml-auto h-4 w-4",
                              selectedSurah.number === surah.number ? "opacity-100" : "opacity-0"
                            )}
                          />
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
          </div>

          <div>
            <label htmlFor="qiraat-select" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Qira&apos;at</label>
            <Select value={qiraat} onValueChange={handleQiraatChange}>
              <SelectTrigger id="qiraat-select" className="w-full">
                <SelectValue placeholder="Select Qira'at" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="hafs">Hafs</SelectItem>
                <SelectItem value="hisham">Hisham</SelectItem>
                <SelectItem value="ibn-dhakwan">Ibn Dhakwan</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div>
            <label htmlFor="font-select" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Font</label>
            <Select value={font} onValueChange={handleFontChange}>
              <SelectTrigger id="font-select" className="w-full">
                <SelectValue placeholder="Select Font" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="-me-quran">Me Quran</SelectItem>
                {qiraat === "hafs" && (
                  <SelectItem value="-digital-khatt">Digital Khatt</SelectItem>
                )}
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* Main Content */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Main Content Header with Navigation */}
        <header className="flex-shrink-0 bg-white dark:bg-gray-800 border-b z-10 shadow-md">
          <div className="max-w-4xl mx-auto p-3 flex flex-wrap justify-center items-center gap-4">
            <Button onClick={handleNextPage} disabled={pageNumber === totalPages} variant="outline">
              &larr; Next
            </Button>
            <div className="flex items-center">
              <Input
                type="number"
                id="pageNumber"
                name="pageNumber"
                value={pageNumber}
                onChange={handlePageInputChange}
                onBlur={handlePageInputBlur}
                className="w-20 text-center"
                min="1"
                max={totalPages}
              />
              <span className="mx-3 text-gray-600 dark:text-gray-400 font-medium">
                / {totalPages}
              </span>
            </div>
            <Button onClick={handlePreviousPage} disabled={pageNumber === 1} variant="outline">
              Previous &rarr;
            </Button>
            <Button
              onClick={toggleListening}
              className={cn(
                "ml-4 gap-2 font-semibold text-white shadow-md",
                listening
                  ? "bg-red-600 hover:bg-red-700 animate-pulse"
                  : "bg-emerald-600 hover:bg-emerald-700"
              )}
              title={
                listening
                  ? "Stop follow-along"
                  : "Recite and the reader finds the ayah and follows along"
              }
              aria-label={listening ? "Stop follow-along" : "Start follow-along"}
            >
              {listening ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
              <span>{listening ? "Listening…" : "Follow along"}</span>
            </Button>
            <Button onClick={toggleDarkMode} variant="ghost" size="icon">
              {isDarkMode ? <FaSun className="h-5 w-5" /> : <FaMoon className="h-5 w-5" />}
            </Button>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon" className="ml-2">
                  <FaCog className="h-5 w-5" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-64">
                <div className="grid gap-4">
                  <div className="space-y-2">
                    <h4 className="font-medium leading-none">Settings</h4>
                    <p className="text-sm text-muted-foreground">
                      Customize the appearance.
                    </p>
                  </div>
                  <div>
                    <label htmlFor="background-color" className="text-sm font-medium">Background Color</label>
                    <div className="flex space-x-2 mt-2">
                      <Button onClick={() => setColorTheme('cream')} className="h-8 w-8 rounded-full" style={{ backgroundColor: colorThemes.cream[isDarkMode ? 'dark' : 'light'], border: '1px solid #ccc' }} />
                      <Button onClick={() => setColorTheme('parchment')} className="h-8 w-8 rounded-full" style={{ backgroundColor: colorThemes.parchment[isDarkMode ? 'dark' : 'light'], border: '1px solid #ccc' }} />
                      <Button onClick={() => setColorTheme('white')} className="h-8 w-8 rounded-full" style={{ backgroundColor: colorThemes.white[isDarkMode ? 'dark' : 'light'], border: '1px solid #ccc' }} />
                      <Button onClick={() => setColorTheme('grey')} className="h-8 w-8 rounded-full" style={{ backgroundColor: colorThemes.grey[isDarkMode ? 'dark' : 'light'], border: '1px solid #ccc' }} />
                    </div>
                  </div>
                  <div>
                    <label htmlFor="border-select" className="text-sm font-medium">Border Style</label>
                    <Select value={border} onValueChange={setBorder}>
                      <SelectTrigger id="border-select" className="w-full mt-2">
                        <SelectValue placeholder="Select Border" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="green">Green</SelectItem>
                        <SelectItem value="red">Red</SelectItem>
                        <SelectItem value="none">None</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {recordingAvailable && (
                    <label className="flex items-start gap-2 text-sm font-medium cursor-pointer">
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-600"
                        checked={recordingConsent === "granted"}
                        onChange={(e) =>
                          chooseRecordingConsent(e.target.checked ? "granted" : "declined")
                        }
                      />
                      <span>
                        Share follow-along recordings
                        <span className="block text-xs font-normal text-muted-foreground mt-1">
                          Your recitation audio and what the reader showed, stored privately
                          and used only to improve follow-along. Turning it on applies from
                          your next session; turning it off stops sharing immediately.
                        </span>
                      </span>
                    </label>
                  )}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </header>

        {/* Main Content */}
        <main className="flex-grow sm:p-6">
          <style>{dynamicStyles}</style>
          <Card className="max-w-5xl mx-auto quranPageContainer md:shadow-lg shadow-none" style={{ backgroundColor }}>
            <CardContent className="text-center text-xl leading-loose border-0 p-0 md:p-2">
              {loading && (
                  <div className="flex justify-center items-center py-4">
                    <FaSpinner className="animate-spin text-blue-600 text-2xl" />
                  </div>
              )}
              {!loading && pageContent ? (
                <div className="flex flex-col md:flex-row items-center justify-center">
                  <div id="mushaf-display" className={`quran-page border-${border}`}>
                    <div className="quran-page-content">
                      {parsedLines.map((line, index) => {
                        if (line.kind === "surah_header") {
                          return <SurahHeader key={index} surahNumber={line.surahNumber} />;
                        }
                        if (line.kind === "basmallah") {
                          return <Basmallah key={index} />;
                        }
                        // Clip the recited-ayah highlight to this line so
                        // unaffected lines keep stable props (memo skips them).
                        let hlStart: number | null = null;
                        let hlEnd: number | null = null;
                        let hlWord: number | null = null;
                        if (
                          listening &&
                          snapshot.ayahStartId !== null &&
                          snapshot.ayahEndId !== null &&
                          line.firstWordId &&
                          line.lastWordId
                        ) {
                          const lineFirst = parseInt(line.firstWordId, 10);
                          const lineLast = parseInt(line.lastWordId, 10);
                          if (
                            snapshot.ayahStartId <= lineLast &&
                            snapshot.ayahEndId >= lineFirst
                          ) {
                            hlStart = snapshot.ayahStartId;
                            hlEnd = snapshot.ayahEndId;
                            hlWord = snapshot.wordId;
                          }
                        }
                        return (
                          <QuranLine
                            key={index}
                            line={line}
                            hlStart={hlStart}
                            hlEnd={hlEnd}
                            hlWord={hlWord}
                            hlHolding={snapshot.phase !== "locked"}
                          />
                        );
                      })}
                    </div>
                  </div>
                  {parsedNotes.length > 0 && (
                    <ul className="p-4 md:p-8">
                      {parsedNotes.map((note, index) => (
                        <li key={index} className="notes">
                          <span style={{ color: "red" }}>{note.redText}</span>
                          {note.trailingText}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                !loading && (
                  <div className="my-4 min-h-[70vh] flex items-center justify-center border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-md">
                    <p className="text-gray-400 text-xl text-center">
                      Could not load page content. Please check the selected
                      Qira&apos;at and Font.
                    </p>
                  </div>
                )
              )}
            </CardContent>
          </Card>
        </main>
      </div>
      <ListeningPill
        snapshot={snapshot}
        onStop={toggleListening}
        onDismissError={stopListening}
        onStopSharing={() => chooseRecordingConsent("declined")}
      />
      <Dialog
        open={consentPromptOpen}
        onOpenChange={(open) => {
          if (!open) dismissConsentPrompt();
        }}
      >
        <DialogContent showCloseButton={false} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Help improve follow-along?</DialogTitle>
            <DialogDescription>
              Share recordings of your follow-along sessions: the audio of your recitation
              and what the reader showed as you recited. They are stored privately and used
              only to improve how follow-along keeps up with recitation. You can change this
              anytime in Settings.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => answerConsentPrompt("declined")}>
              No thanks
            </Button>
            <Button
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={() => answerConsentPrompt("granted")}
            >
              Share recordings
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </div>
  );
}
