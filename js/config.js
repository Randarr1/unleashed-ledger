// Shop settings baked into the app.
//
// SYNC: after running supabase/setup.sql in your Supabase project, paste the
// Project URL and the PUBLIC key (Settings → API Keys: "publishable" key, or the
// legacy "anon public" key) below and re-upload the app. That key is meant to be
// public — the shop's data is protected by the JOIN CODE, which is never stored here.
// Leave them empty to type them into the app instead (Menu → Sync).

export const SYNC_DEFAULTS = {
  url: 'https://aaxxrlvpvdqvkltmtbeq.supabase.co',
  key: 'sb_publishable_26NDIbio2ceQgx5k1JzZfw_Yuo9PS5-',
};

export const SHOP = {
  name: 'Unleashed Sports Cards',
  place: 'Shamokin Dam, PA',
  tagline: 'Unleash the game! Own history.',
};
