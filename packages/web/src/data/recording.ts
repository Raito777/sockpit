/**
 * Enregistrement côté page : les événements reçus (triés par heure), le volume par seconde pour
 * la frise, le lien cause → effet, et l'état des clients et des groupes.
 *
 * Volontairement hors de la réactivité de Vue (des centaines de milliers d'objets) : la page
 * observe un numéro de version incrémenté à chaque lot.
 */

import type { Batch, Counters, ObsEvent } from "@sockpit/protocol";

/** Volume d'une seconde. */
export interface Bucket {
  /** messages client → serveur */
  in: number;
  /** envois directs */
  out: number;
  /** diffusions (une par envoi, quel que soit le nombre de destinataires) */
  bcast: number;
  /** livraisons : 1 par envoi direct, n par diffusion */
  deliveries: number;
  /** écritures retardées sur le réseau */
  wire: number;
  /** déclenchements d'enregistrement */
  trigger: number;
}

export interface ClientState {
  sid: string;
  label?: string;
  groups: Set<string>;
}

const emptyBucket = (): Bucket => ({ in: 0, out: 0, bcast: 0, deliveries: 0, wire: 0, trigger: 0 });

export class Recording {
  /** événements triés par `t` (ordre d'arrivée à heure égale) */
  events: ObsEvent[] = [];
  /** volume par seconde (clé : seconde depuis l'époque) */
  readonly buckets = new Map<number, Bucket>();
  readonly clients = new Map<string, ClientState>();
  lastCounters: Counters | undefined;
  /** lots reçus, événements perdus signalés par le module, trous de séquence */
  batches = 0;
  dropped = 0;
  gaps = 0;
  /** événements retirés au début pour rester sous `maxEvents` */
  evicted = 0;
  private byId = new Map<number, ObsEvent>();
  private effectsOf = new Map<number, ObsEvent[]>();
  private lastSeq = new Map<string, number>();

  constructor(readonly maxEvents = 500_000) {}

  /** Ajoute un lot ; renvoie les événements ajoutés (triés). */
  ingest(batch: Batch): ObsEvent[] {
    this.batches++;
    this.dropped += batch.dropped;
    const prev = this.lastSeq.get(batch.agent.id);
    if (prev !== undefined && batch.seq !== prev + 1) this.gaps++;
    this.lastSeq.set(batch.agent.id, batch.seq);
    if (batch.counters) this.lastCounters = batch.counters;
    if (batch.snapshot) this.applySnapshot(batch);

    const added = [...batch.events].sort((a, b) => a.t - b.t);
    const lastT = this.events.length ? this.events[this.events.length - 1].t : -Infinity;
    for (const e of added) {
      this.events.push(e);
      this.index(e);
    }
    // Les dernières secondes envoyées après un déclenchement sont plus anciennes : rare, on retrie.
    if (added.length && added[0].t < lastT) this.events.sort((a, b) => a.t - b.t);
    if (this.events.length > this.maxEvents) this.evict(Math.ceil(this.maxEvents / 10));
    return added;
  }

  /** Message entrant d'id donné (pour remonter à la cause d'un envoi). */
  cause(e: ObsEvent): ObsEvent | undefined {
    return "cause" in e && e.cause !== undefined ? this.byId.get(e.cause) : undefined;
  }

  /** Envois, entrées et sorties de groupe provoqués par un message entrant. */
  effects(e: ObsEvent): ObsEvent[] {
    return e.k === "in" && e.id !== undefined ? (this.effectsOf.get(e.id) ?? []) : [];
  }

  /** Écritures retardées vers ce client dans la seconde qui suit `t`. */
  wireAfter(sid: string, t: number, withinMs = 1_000): ObsEvent[] {
    const out: ObsEvent[] = [];
    for (let i = indexAt(this.events, t); i < this.events.length && this.events[i].t <= t + withinMs; i++) {
      const e = this.events[i];
      if (e.k === "wire" && e.sid === sid) out.push(e);
    }
    return out;
  }

  /**
   * Données de la frise : secondes et séries alignées, pour uPlot. La seconde la plus récente,
   * encore en cours, est laissée de côté (sinon les courbes plongent à droite en direct).
   */
  series(): [number[], number[], number[], number[], number[]] {
    const secs = [...this.buckets.keys()].sort((a, b) => a - b);
    if (secs.length > 1) secs.pop();
    const x: number[] = [];
    const inn: number[] = [];
    const out: number[] = [];
    const bcast: number[] = [];
    const deliveries: number[] = [];
    if (secs.length === 0) return [x, inn, out, bcast, deliveries];
    // Secondes sans événement : zéro, pour une frise continue.
    for (let s = secs[0]; s <= secs[secs.length - 1]; s++) {
      const b = this.buckets.get(s) ?? emptyBucket();
      x.push(s);
      inn.push(b.in);
      out.push(b.out);
      bcast.push(b.bcast);
      deliveries.push(b.deliveries);
    }
    return [x, inn, out, bcast, deliveries];
  }

  groups(): Map<string, string[]> {
    const groups = new Map<string, string[]>();
    for (const c of this.clients.values()) {
      for (const g of c.groups) {
        let list = groups.get(g);
        if (!list) groups.set(g, (list = []));
        list.push(c.sid);
      }
    }
    return groups;
  }

  private index(e: ObsEvent) {
    const s = Math.floor(e.t / 1000);
    let b = this.buckets.get(s);
    if (!b) this.buckets.set(s, (b = emptyBucket()));
    switch (e.k) {
      case "in":
        b.in++;
        if (e.id !== undefined) this.byId.set(e.id, e);
        break;
      case "out":
        b.out++;
        b.deliveries++;
        break;
      case "bcast":
        b.bcast++;
        b.deliveries += e.n;
        break;
      case "wire":
        b.wire++;
        break;
      case "trigger":
        b.trigger++;
        break;
      case "connect":
        this.clients.set(e.sid, { sid: e.sid, label: e.label, groups: new Set() });
        break;
      case "disconnect":
        this.clients.delete(e.sid);
        break;
      case "join":
        this.clients.get(e.sid)?.groups.add(e.group);
        break;
      case "leave":
        this.clients.get(e.sid)?.groups.delete(e.group);
        break;
    }
    if ("cause" in e && e.cause !== undefined) {
      let list = this.effectsOf.get(e.cause);
      if (!list) this.effectsOf.set(e.cause, (list = []));
      list.push(e);
    }
  }

  private applySnapshot(batch: Batch) {
    this.clients.clear();
    for (const nsp of Object.values(batch.snapshot!.namespaces)) {
      for (const s of nsp.sockets) this.clients.set(s.sid, { sid: s.sid, label: s.label, groups: new Set(s.groups) });
    }
  }

  private evict(n: number) {
    const gone = this.events.splice(0, n);
    this.evicted += gone.length;
    for (const e of gone) {
      if (e.k === "in" && e.id !== undefined) {
        this.byId.delete(e.id);
        this.effectsOf.delete(e.id);
      }
    }
    const first = this.events.length ? Math.floor(this.events[0].t / 1000) : Infinity;
    for (const s of this.buckets.keys()) if (s < first) this.buckets.delete(s);
  }
}

/** Premier indice dont l'heure est ≥ t (recherche dichotomique ; `list` triée par `t`). */
export function indexAt(list: readonly { t: number }[], t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
