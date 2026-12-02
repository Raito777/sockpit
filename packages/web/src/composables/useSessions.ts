/**
 * Recordings kept by the collector: the list, the file size, and the actions on them
 * (freeze the black box, record, stop, delete, load one to replay it).
 */

import { computed, shallowRef } from "vue";
import type { Batch } from "@sockpit/protocol";
import type { SessionInfo, StorageInfo } from "../data/live.js";

export function useSessions(options: { onUnauthorized: () => void }) {
  /** sessions recorded by the collector, newest first */
  const sessions = shallowRef<SessionInfo[]>([]);
  /** the one being replayed */
  const current = shallowRef<SessionInfo | null>(null);
  /** size of the sessions file */
  const storage = shallowRef<StorageInfo | null>(null);
  /** manual recording in progress ("Record" button) */
  const recordingSession = computed(() => sessions.value.find((x) => x.kind === "manual" && x.endedAt === null) ?? null);
  /** id of the last session saved from this page (shown as "New" until another one is opened) */
  const fresh = shallowRef<number | null>(null);

  async function api<T>(method: string, path: string, body?: unknown): Promise<T | undefined> {
    try {
      const res = await fetch(
        path,
        body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      );
      if (res.status === 401) options.onUnauthorized();
      return res.ok ? ((await res.json()) as T) : undefined;
    } catch {
      return undefined;
    }
  }

  /** List received from the collector (hello, sessions message). */
  function setList(list: SessionInfo[], st?: StorageInfo) {
    sessions.value = list;
    if (st) storage.value = st;
    const cur = current.value;
    if (cur) current.value = list.find((s) => s.id === cur.id) ?? cur;
  }

  async function refresh() {
    const [list, st] = await Promise.all([api<SessionInfo[]>("GET", "/api/sessions"), api<StorageInfo>("GET", "/api/storage")]);
    if (list) setList(list, st);
    else if (st) storage.value = st;
  }

  /** Freezes the collector's black box (the last minutes) into a session. */
  async function freeze(name = "") {
    const s = await api<SessionInfo>("POST", `/api/sessions/freeze?name=${encodeURIComponent(name)}`);
    if (s) fresh.value = s.id;
    await refresh();
    return s;
  }

  async function startRecording(name = "") {
    const s = await api<SessionInfo>("POST", `/api/sessions/record?name=${encodeURIComponent(name)}`);
    await refresh();
    return s;
  }

  async function stopRecording() {
    const r = recordingSession.value;
    if (r) {
      await api("POST", `/api/sessions/${r.id}/stop`);
      fresh.value = r.id;
    }
    await refresh();
  }

  async function remove(id: number) {
    await api("DELETE", `/api/sessions/${id}`);
    await refresh();
  }

  /** Keeps a session (never replaced by newer ones), or lets it go. */
  async function keep(id: number, kept = true) {
    await api("PATCH", `/api/sessions/${id}`, { kept });
    await refresh();
  }

  async function rename(id: number, name: string) {
    await api("PATCH", `/api/sessions/${id}`, { name: name.trim() });
    await refresh();
  }

  /** Loads a session's batches (to replay it). */
  async function load(id: number) {
    const data = await api<{ session: SessionInfo; batches: Batch[] }>("GET", `/api/sessions/${id}`);
    if (data && fresh.value === id) fresh.value = null;
    return data;
  }

  const exportUrl = (id: number) => `/api/sessions/${id}/export`;

  /** Markdown summary of a session, to paste in a ticket or a conversation. */
  async function summary(id: number): Promise<string> {
    const res = await fetch(`/api/sessions/${id}/summary?format=md`, { method: "GET" });
    if (res.status === 401) options.onUnauthorized();
    if (!res.ok) throw new Error(String(res.status));
    return res.text();
  }

  return { sessions, current, storage, recordingSession, fresh, api, setList, refresh, freeze, startRecording, stopRecording, remove, keep, rename, load, exportUrl, summary };
}

export type Sessions = ReturnType<typeof useSessions>;
