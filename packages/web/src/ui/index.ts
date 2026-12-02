/**
 * Sockpit design system: generic building blocks, knowing nothing about recordings or the
 * collector. Screens (src/features) are built only from these.
 * Styles: import "./ui/base.css" once (fonts, tokens, reset).
 */

export { default as SpBadge } from "./components/SpBadge.vue";
export { default as SpButton } from "./components/SpButton.vue";
export type { ButtonSize, ButtonTone, ButtonVariant } from "./components/SpButton.vue";
export { default as SpChecklist } from "./components/SpChecklist.vue";
export type { ChecklistItem } from "./components/SpChecklist.vue";
export { default as SpChip } from "./components/SpChip.vue";
export { default as SpCopyField } from "./components/SpCopyField.vue";
export { default as SpDialog } from "./components/SpDialog.vue";
export { default as SpIcon } from "./components/SpIcon.vue";
export type { IconName } from "./components/SpIcon.vue";
export { default as SpLogo } from "./components/SpLogo.vue";
export { default as SpMenu } from "./components/SpMenu.vue";
export { default as SpMenuItem } from "./components/SpMenuItem.vue";
export { default as SpNotice } from "./components/SpNotice.vue";
export { default as SpPanel } from "./components/SpPanel.vue";
export { default as SpSearch } from "./components/SpSearch.vue";
export { default as SpSegmented } from "./components/SpSegmented.vue";
export type { SegmentedOption } from "./components/SpSegmented.vue";
export { default as SpSparkline } from "./components/SpSparkline.vue";
export { default as SpStatus } from "./components/SpStatus.vue";
export { default as SpTextField } from "./components/SpTextField.vue";

export { useClipboard } from "./composables/useClipboard.js";
export { useDisclosure } from "./composables/useDisclosure.js";
export { isTyping, useHotkeys, type HotkeyMap } from "./composables/useHotkeys.js";
export { useNow } from "./composables/useNow.js";
export { alpha, token, type TokenName } from "./theme.js";
