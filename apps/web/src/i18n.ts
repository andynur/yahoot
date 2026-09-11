import { useSyncExternalStore } from "react";

/**
 * Two languages, no library.
 *
 * The room is Indonesian and the interface was written in English, so both are
 * needed — but an i18n framework here would be several times the size of the
 * dictionary it carries. This is a plain object, a module-level store and a
 * hook: the whole thing costs the bundle less than one of its own screens.
 *
 * The store lives outside React (`useSyncExternalStore`) so that a language
 * switch repaints every mounted view at once without threading a provider
 * through the tree, and so the choice survives a reload.
 */
export const LANGS = ["en", "id"] as const;
export type Lang = (typeof LANGS)[number];

export const LANG_NAME: Record<Lang, string> = {
  en: "English",
  id: "Bahasa Indonesia",
};

const STORAGE_KEY = "yahoot:lang";

/** English by default — the choice a teacher makes is remembered per device. */
function read(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && (LANGS as readonly string[]).includes(saved))
      return saved as Lang;
  } catch {
    /* private mode — fall through to the default */
  }
  return "en";
}

let current: Lang = read();
const listeners = new Set<() => void>();

export function setLang(lang: Lang): void {
  if (lang === current) return;
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* the choice just won't persist */
  }
  // Screen readers and `lang`-sensitive CSS both key off this.
  document.documentElement.lang = lang;
  for (const l of listeners) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * The active language, outside React.
 *
 * The hook is what views use; this is for the modules that have no render to
 * hang off — the canvas share card, and the date formatter it calls.
 */
export function currentLang(): Lang {
  return current;
}

export function useLang(): Lang {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => "en" as Lang,
  );
}

// ---------------------------------------------------------------------------
// The dictionary
// ---------------------------------------------------------------------------

type Entry = { en: string; id: string };

const S = {
  // -- shared ---------------------------------------------------------------
  "common.cancel": { en: "Cancel", id: "Batal" },
  "common.delete": { en: "Delete", id: "Hapus" },
  "common.back": { en: "Back", id: "Kembali" },
  "common.saving": { en: "Saving…", id: "Menyimpan…" },
  "common.loading": { en: "Loading", id: "Memuat" },
  "common.player_one": { en: "player", id: "pemain" },
  "common.player_other": { en: "players", id: "pemain" },
  "common.question_one": { en: "question", id: "soal" },
  "common.question_other": { en: "questions", id: "soal" },

  // -- home -----------------------------------------------------------------
  "home.tagline": {
    en: "Live classroom quizzes. No app, no accounts for students.",
    id: "Kuis kelas langsung. Tanpa aplikasi, tanpa akun untuk siswa.",
  },
  "home.tagline2": {
    en: "Host on the big screen · play on your device",
    id: "Tayangkan di layar besar · main di perangkatmu",
  },
  "home.host": {
    en: "I'm the teacher — host a game",
    id: "Saya guru — tayangkan permainan",
  },

  // -- auth -----------------------------------------------------------------
  "auth.title": { en: "Teacher sign in", id: "Masuk guru" },
  "auth.email": { en: "Email", id: "Email" },
  "auth.password": { en: "Password", id: "Kata sandi" },
  "auth.signIn": { en: "Sign in", id: "Masuk" },
  "auth.createAccount": { en: "Create account", id: "Buat akun" },
  "auth.needAccount": {
    en: "Need an account? Register",
    id: "Belum punya akun? Daftar",
  },
  "auth.haveAccount": {
    en: "Have an account? Sign in",
    id: "Sudah punya akun? Masuk",
  },

  // -- dashboard ------------------------------------------------------------
  "dash.title": { en: "Dashboard", id: "Beranda" },
  "dash.reports": { en: "Reports", id: "Laporan" },
  "dash.signOut": { en: "Sign out", id: "Keluar" },
  "dash.yourQuizzes": { en: "Your quizzes", id: "Kuis kamu" },
  "dash.emptyTitle": {
    en: "Nothing to host yet",
    id: "Belum ada yang bisa ditayangkan",
  },
  "dash.empty": {
    en: "Build a quiz, then put it on the projector and let the class join with a PIN.",
    id: "Buat satu kuis, tayangkan di proyektor, lalu biarkan kelas bergabung dengan PIN.",
  },
  "dash.noMatch": {
    en: "No quiz matches “{query}”.",
    id: "Tidak ada kuis yang cocok dengan “{query}”.",
  },
  "dash.search": { en: "Search quizzes…", id: "Cari kuis…" },
  "dash.searchLabel": {
    en: "Search quizzes by title",
    id: "Cari kuis berdasarkan judul",
  },
  "dash.sort": { en: "Sort", id: "Urutkan" },
  "dash.show": { en: "Show", id: "Tampil" },
  "dash.sort.newest": { en: "Newest first", id: "Terbaru dulu" },
  "dash.sort.oldest": { en: "Oldest first", id: "Terlama dulu" },
  "dash.sort.most": { en: "Most questions", id: "Soal terbanyak" },
  "dash.sort.fewest": { en: "Fewest questions", id: "Soal tersedikit" },
  "dash.updated": { en: "Updated {when}", id: "Diperbarui {when}" },
  "dash.edit": { en: "Edit", id: "Sunting" },
  "dash.host": { en: "Host", id: "Tayangkan" },
  "dash.newQuiz": { en: "+ New quiz", id: "+ Kuis baru" },
  "dash.prev": { en: "← Prev", id: "← Sebelumnya" },
  "dash.next": { en: "Next →", id: "Berikutnya →" },
  "dash.range": {
    en: "{from}–{to} of {total}",
    id: "{from}–{to} dari {total}",
  },
  "dash.pagesLabel": { en: "Quiz list pages", id: "Halaman daftar kuis" },

  // -- dashboard stats ------------------------------------------------------
  "stats.label": { en: "Your totals so far", id: "Total Anda sejauh ini" },
  "stats.quizzes": { en: "Quizzes", id: "Kuis" },
  "stats.games": { en: "Games hosted", id: "Sesi dimainkan" },
  "stats.players": { en: "Players so far", id: "Pemain sejauh ini" },
  "stats.biggest": { en: "Biggest class", id: "Kelas terbesar" },
  "stats.lastGame": { en: "Last game {when}", id: "Sesi terakhir {when}" },

  // -- delete / dialogs -----------------------------------------------------
  "dialog.deleteQuiz.title": { en: "Delete this quiz?", id: "Hapus kuis ini?" },
  "dialog.deleteQuiz.body": {
    en: "“{title}” and every past game result for it will be deleted. This cannot be undone.",
    id: "“{title}” beserta seluruh hasil permainannya akan dihapus. Tindakan ini tidak bisa dibatalkan.",
  },
  "dialog.deleteQuiz.confirm": {
    en: "Yes, delete it",
    id: "Ya, hapus",
  },
  "dialog.stopSharing.title": {
    en: "Withdraw the public link?",
    id: "Tarik tautan publik?",
  },
  "dialog.stopSharing.body": {
    en: "Anyone holding the link will stop being able to open the results.",
    id: "Siapa pun yang menyimpan tautan ini tidak akan bisa membukanya lagi.",
  },
  "dialog.stopSharing.confirm": { en: "Withdraw it", id: "Tarik tautan" },
  "dialog.closeGame.title": { en: "Close this game?", id: "Tutup sesi ini?" },
  "dialog.closeGame.body": {
    en: "The PIN stops working and everyone waiting is sent home. Scores from any questions already played are kept.",
    id: "PIN akan berhenti berfungsi dan semua yang menunggu akan dikeluarkan. Skor dari soal yang sudah dimainkan tetap tersimpan.",
  },
  "dialog.closeGame.confirm": { en: "Close it", id: "Tutup sesi" },
  "dialog.ok": { en: "OK", id: "OK" },

  // -- quiz editor ----------------------------------------------------------
  "ed.quiz": { en: "Quiz", id: "Kuis" },
  "ed.loadingQuiz": { en: "Loading the quiz", id: "Memuat kuis" },
  "ed.editQuiz": { en: "Edit quiz", id: "Sunting kuis" },
  "ed.newQuiz": { en: "New quiz", id: "Kuis baru" },
  "ed.quizTitle": { en: "Quiz title", id: "Judul kuis" },
  "ed.addMultiple": { en: "Multiple choice", id: "Pilihan ganda" },
  "ed.addMultipleHint": {
    en: "2–6 answers, one of them correct",
    id: "2–6 jawaban, satu yang benar",
  },
  "ed.addTrueFalse": { en: "True / False", id: "Benar / Salah" },
  "ed.addTrueFalseHint": {
    en: "Exactly two answers, decided fast",
    id: "Tepat dua jawaban, cepat diputuskan",
  },
  "ed.csvBarTitle": {
    en: "Already have the questions in a spreadsheet?",
    id: "Sudah punya soalnya di spreadsheet?",
  },
  "ed.csvBarHint": {
    en: "Import them all at once. The template's last column takes an image or YouTube URL, so the media comes in with the question.",
    id: "Impor semuanya sekaligus. Kolom terakhir templat menerima URL gambar atau YouTube, jadi medianya ikut terbawa bersama soal.",
  },
  "ed.importCsv": { en: "📥 Import CSV", id: "📥 Impor CSV" },
  "ed.csvTemplate": { en: "📄 Download template", id: "📄 Unduh templat" },
  "ed.imported_one": {
    en: "Imported {count} question.",
    id: "{count} soal diimpor.",
  },
  "ed.imported_other": {
    en: "Imported {count} questions.",
    id: "{count} soal diimpor.",
  },
  "ed.importedNone": { en: "Nothing imported.", id: "Tidak ada yang diimpor." },
  "ed.dismiss": { en: "Dismiss", id: "Tutup" },
  "ed.saveChanges": { en: "Save changes", id: "Simpan perubahan" },
  "ed.createQuiz": { en: "Create quiz", id: "Buat kuis" },
  "ed.discard": { en: "Discard", id: "Buang" },
  "ed.settings": { en: "Quiz settings", id: "Pengaturan kuis" },
  "ed.defaultTime": { en: "Default time (sec)", id: "Waktu bawaan (detik)" },
  "ed.defaultPoints": { en: "Default points", id: "Poin bawaan" },
  "ed.background": { en: "Showcase background", id: "Latar tayangan" },
  "ed.pasteImageUrl": {
    en: "…or paste an image URL (optional)",
    id: "…atau tempel URL gambar (opsional)",
  },
  "ed.pasteImageUrlShort": {
    en: "…or paste an image URL",
    id: "…atau tempel URL gambar",
  },
  "ed.pasteYouTube": {
    en: "Paste a YouTube link",
    id: "Tempel tautan YouTube",
  },
  "ed.removeBackground": {
    en: "Remove background image",
    id: "Hapus gambar latar",
  },
  "ed.moveUp": { en: "Move up", id: "Naikkan" },
  "ed.moveDown": { en: "Move down", id: "Turunkan" },
  "ed.deleteQuestion": { en: "Delete question", id: "Hapus soal" },
  "ed.typeQuestion": { en: "Type the question…", id: "Tulis soalnya…" },
  "ed.answerN": { en: "Answer {n}", id: "Jawaban {n}" },
  "ed.correctAnswer": { en: "Correct answer", id: "Jawaban benar" },
  "ed.removeAnswer": { en: "Remove answer", id: "Hapus jawaban" },
  "ed.time": { en: "Time (sec)", id: "Waktu (detik)" },
  "ed.points": { en: "Points", id: "Poin" },

  // -- reports --------------------------------------------------------------
  "rep.title": { en: "Reports", id: "Laporan" },
  "rep.backToQuizzes": { en: "Back to quizzes", id: "Kembali ke kuis" },
  "rep.allReports": { en: "All reports", id: "Semua laporan" },
  "rep.empty": {
    en: "No games played yet. Host one and the report will show up here.",
    id: "Belum ada sesi. Tayangkan satu dan laporannya akan muncul di sini.",
  },
  "rep.search": { en: "Search reports…", id: "Cari laporan…" },
  "rep.searchLabel": {
    en: "Search reports by quiz title or PIN",
    id: "Cari laporan berdasarkan judul kuis atau PIN",
  },
  "rep.noMatch": {
    en: "No report matches “{query}”.",
    id: "Tidak ada laporan yang cocok dengan “{query}”.",
  },
  "rep.sort": { en: "Sort", id: "Urutkan" },
  "rep.show": { en: "Show", id: "Tampil" },
  "rep.sort.newest": { en: "Newest first", id: "Terbaru dulu" },
  "rep.sort.oldest": { en: "Oldest first", id: "Terlama dulu" },
  "rep.sort.most": { en: "Most players", id: "Pemain terbanyak" },
  "rep.sort.fewest": { en: "Fewest players", id: "Pemain tersedikit" },
  "rep.prev": { en: "← Prev", id: "← Sebelumnya" },
  "rep.next": { en: "Next →", id: "Berikutnya →" },
  "rep.range": {
    en: "{from}–{to} of {total}",
    id: "{from}–{to} dari {total}",
  },
  "rep.pagesLabel": { en: "Report list pages", id: "Halaman daftar laporan" },
  "rep.viewReport": { en: "View report", id: "Lihat laporan" },
  "rep.viewPodium": { en: "View podium", id: "Lihat podium" },
  "rep.nobodyFinished": {
    en: "Nobody finished this game",
    id: "Tidak ada yang menyelesaikan sesi ini",
  },
  "rep.stillOpen": { en: "still open", id: "masih berjalan" },
  "rep.shared": { en: "shared", id: "dibagikan" },
  "rep.podiumSharing": { en: "🏆 Podium & sharing", id: "🏆 Podium & berbagi" },
  "rep.finalStandings": { en: "Final standings", id: "Klasemen akhir" },
  "rep.breakdown": { en: "Per-question breakdown", id: "Rincian per soal" },
  "rep.hardest": {
    en: "Hardest question ({pct}% correct): “{prompt}”",
    id: "Soal tersulit ({pct}% benar): “{prompt}”",
  },
  "rep.exportCsv": { en: "⬇ Export CSV", id: "⬇ Ekspor CSV" },
  "rep.loading": { en: "Loading the report", id: "Memuat laporan" },
  "rep.loadFailed": {
    en: "could not load report",
    id: "laporan gagal dimuat",
  },
  "rep.col.rank": { en: "#", id: "#" },
  "rep.col.nickname": { en: "Nickname", id: "Nama" },
  "rep.col.correct": { en: "Correct", id: "Benar" },
  "rep.col.score": { en: "Score", id: "Skor" },
  "rep.qstat": {
    en: "{correct} of {answered} correct · avg {points} pts",
    id: "{correct} dari {answered} benar · rata-rata {points} poin",
  },

  // -- host -----------------------------------------------------------------
  "host.resuming": { en: "Resuming", id: "Melanjutkan" },
  "host.loadingGame": { en: "Loading the game", id: "Memuat sesi" },
  "host.connecting": { en: "Connecting", id: "Menyambung" },
  "host.backToDashboard": { en: "Back to dashboard", id: "Kembali ke dasbor" },
  "host.reconnecting": { en: "reconnecting…", id: "menyambung ulang…" },
  "host.joinAt": { en: "Join at", id: "Gabung di" },
  "host.gamePin": { en: "Game PIN", id: "PIN Permainan" },
  "host.playerCount": { en: "👥 {count} players", id: "👥 {count} pemain" },
  "host.start": { en: "Start", id: "Mulai" },
  "host.closeGame": { en: "Close game", id: "Tutup sesi" },
  "host.trueFalse": { en: "True or False", id: "Benar atau Salah" },
  "host.getReady": { en: "Get ready…", id: "Bersiap…" },
  "host.answered": { en: "{count} answered", id: "{count} menjawab" },
  "host.timesUp": { en: "Time's up!", id: "Waktu habis!" },
  "host.scoring": { en: "Scoring", id: "Menghitung skor" },
  "host.scoreboard": { en: "Scoreboard", id: "Papan skor" },
  "host.toScoreboard": { en: "Scoreboard →", id: "Papan skor →" },
  "host.nextQuestion": { en: "Next question →", id: "Soal berikutnya →" },
  "host.endNow": { en: "End now", id: "Akhiri sekarang" },
  "host.finishGame": { en: "Finish game", id: "Selesaikan sesi" },
  "host.podium": { en: "🎉 Podium", id: "🎉 Podium" },
  "host.resultsSaved": { en: "Results saved.", id: "Hasil tersimpan." },

  // -- player ---------------------------------------------------------------
  "play.join": { en: "Join the game", id: "Ikut bermain" },
  "play.pinLabel": { en: "Game PIN", id: "PIN Permainan" },
  "play.pinAria": {
    en: "Game PIN, {n} digits",
    id: "PIN Permainan, {n} angka",
  },
  "play.pickAvatar": { en: "Pick your avatar", id: "Pilih avatar" },
  "play.nickname": {
    en: "Nickname (optional)",
    id: "Nama panggilan (opsional)",
  },
  "play.enter": { en: "Enter", id: "Masuk" },
  "play.youreIn": { en: "You're in!", id: "Kamu masuk!" },
  "play.sitTight": {
    en: "See your name on the screen? Sit tight",
    id: "Sudah lihat namamu di layar? Tunggu sebentar",
  },
  "play.lockedIn": { en: "Locked in!", id: "Terkunci!" },
  "play.waitingOthers": {
    en: "Waiting for everyone else",
    id: "Menunggu yang lain",
  },
  "play.reconnecting": { en: "Reconnecting…", id: "Menyambung ulang…" },
  "play.pts": { en: "{score} pts", id: "{score} poin" },

  // -- sharing --------------------------------------------------------------
  "share.shareResult": { en: "Share result", id: "Bagikan hasil" },
  "share.copyImage": { en: "Copy image", id: "Salin gambar" },
  "share.preparing": { en: "Preparing…", id: "Menyiapkan…" },
  "share.saveImage": { en: "Save image", id: "Simpan gambar" },
  "share.publicLink": { en: "Public link", id: "Tautan publik" },
  "share.copyLink": { en: "Copy link", id: "Salin tautan" },
  "share.stopSharing": { en: "Stop sharing", id: "Berhenti berbagi" },
  "share.linkCopied": { en: "Link copied.", id: "Tautan disalin." },
  "share.linkWithdrawn": {
    en: "Link withdrawn — it no longer opens.",
    id: "Tautan ditarik — sudah tidak bisa dibuka.",
  },
} satisfies Record<string, Entry>;

export type Key = keyof typeof S;

/** Fill `{name}` placeholders. Missing values are left visible, not blanked. */
function interpolate(
  text: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in vars ? String(vars[name]) : whole,
  );
}

export function translate(
  lang: Lang,
  key: Key,
  vars?: Record<string, string | number>,
): string {
  return interpolate(S[key][lang], vars);
}

/**
 * The hook every view uses: `const t = useT()`, then `t("dash.title")`.
 *
 * Returns a plain function rather than a component so it works in an attribute,
 * a title, an aria-label — the places a `<Trans>` element cannot go.
 */
export function useT(): (
  key: Key,
  vars?: Record<string, string | number>,
) => string {
  const lang = useLang();
  return (key, vars) => translate(lang, key, vars);
}

/** Singular/plural without a plural-rules engine: the two words, chosen here. */
export function usePlural(): (count: number, one: Key, other: Key) => string {
  const t = useT();
  return (count, one, other) => t(count === 1 ? one : other);
}
