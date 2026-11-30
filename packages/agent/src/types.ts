/**
 * Format d'événement v1 : le contrat entre le module (agent), le collecteur et la page.
 * Décrit avec TypeBox dans @sockpit/protocol (une seule source pour les types et le schéma JSON) ;
 * le module n'en importe que les types : aucune dépendance à l'exécution.
 * Description complète : docs/format-v1.md.
 */

export type {
  AgentInfo, AgentMode, Batch, CollectorReply, Counters, ObsEvent, ObsEventKind, Shed, Snapshot, TriggerSource, TypeCounter,
} from "@sockpit/protocol";
