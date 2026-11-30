// Instagram / Facebook 계정 정의 및 환경변수 매핑.
// Instagram 계정 키(on, off, meliv)는 instagram.gs와 동일한 명명 규칙을 따른다.
export const META_ACCOUNTS = Object.freeze({
  ig_on: Object.freeze({
    platform: 'instagram',
    name: 'Instagram · seonmin.on',
    expectedUsername: 'seonmin.on',
    tokenEnv: 'IG_TOKEN_ON',
    idEnv: 'IG_ON_USER_ID',
  }),
  ig_off: Object.freeze({
    platform: 'instagram',
    name: 'Instagram · seonmin.off',
    expectedUsername: 'seonmin.off',
    tokenEnv: 'IG_TOKEN_OFF',
    idEnv: 'IG_OFF_USER_ID',
  }),
  ig_meliv: Object.freeze({
    platform: 'instagram',
    name: 'Instagram · Meliv Music',
    expectedUsername: 'meliv.music',
    tokenEnv: 'IG_TOKEN_MELIV',
    idEnv: 'IG_MELIV_USER_ID',
  }),
  ig_viriditas: Object.freeze({
    platform: 'instagram',
    name: 'Instagram · Viriditas Worship',
    expectedUsername: 'viriditas.worship',
    tokenEnv: 'IG_TOKEN_VIRIDITAS',
    idEnv: 'IG_VIRIDITAS_USER_ID',
  }),
  fb_seonmin: Object.freeze({
    platform: 'facebook',
    name: 'Facebook · Seonmin',
    expectedName: 'Seonmin',
    tokenEnv: 'FB_TOKEN_SEONMIN',
    idEnv: 'FB_PAGE_ID_SEONMIN',
  }),
  fb_meliv: Object.freeze({
    platform: 'facebook',
    name: 'Facebook · Meliv Music',
    expectedName: 'Meliv Music',
    tokenEnv: 'FB_TOKEN_MELIV',
    idEnv: 'FB_PAGE_ID_MELIV',
  }),
  fb_viriditas: Object.freeze({
    platform: 'facebook',
    name: 'Facebook · Viriditas Worship',
    expectedName: 'Viriditas Worship',
    tokenEnv: 'FB_TOKEN_VIRIDITAS',
    idEnv: 'FB_PAGE_ID_VIRIDITAS',
  }),
});

export const ACCOUNT_KEYS = Object.freeze(Object.keys(META_ACCOUNTS));
