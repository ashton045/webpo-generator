export const JNN_API_BASE = 'https://jnn-pa.googleapis.com';
export const YT_BASE = 'https://www.youtube.com';
export const JNN_API_KEY = 'AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw';
export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36(KHTML, like Gecko)';
export const REG_FOR_BASE64 = /[-_.]/g;
export const BASE64_MAP = { '-': '+', _: '/', '.': '=' };
export const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
export const COLD_START_MAX_BINDING_BYTES = 247;

export const BindingKind = Object.freeze({
    VIDEO: 'video',
    LIVING_ROOM: 'living_room',
    VISITOR: 'visitor',
    CUSTOM: 'custom'
});

export const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
export const LIVING_ROOM_ID_PATTERN = /^[A-Za-z0-9+/_-]{11}=$/;
