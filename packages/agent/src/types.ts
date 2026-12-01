/**
 * Event format v1: the contract between the module (agent), the collector and the page.
 * Described with TypeBox in @sockpit/protocol (single source for the types and the JSON schema);
 * the module only imports its types: no runtime dependency.
 */

export type {
  AgentInfo, AgentMode, Batch, CollectorReply, Counters, ObsEvent, ObsEventKind, Shed, Snapshot, TriggerSource, TypeCounter,
} from "@sockpit/protocol";
