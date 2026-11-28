// 测试桩：SillyTavern /script.js 的最小导出
export const eventSource = {
    on() {}, once() {}, emit() {}, removeListener() {},
};
export const event_types = {
    MESSAGE_SENT: 'message_sent', MESSAGE_RECEIVED: 'message_received',
    USER_MESSAGE_RENDERED: 'user_message_rendered', CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    CHAT_CHANGED: 'chat_changed', GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    GENERATION_STARTED: 'generation_started', GENERATION_ENDED: 'generation_ended',
};
export let saveCalls = 0;
export function saveSettingsDebounced() { saveCalls += 1; globalThis.__tfSaveCalls = saveCalls; }
