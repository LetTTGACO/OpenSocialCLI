// From DouyinDataReview collector/directApi.mjs, MIT license.
import { createHash } from "node:crypto";

// Protocol reference: TikTokDownloader/src/encrypt/websign.py and
// cv-cat/DouYin_Spider/utils/secsdk_web_sign.py. The SDK signs the encoded query
// including a_bogus, UIFID and a seconds timestamp; URLSearchParams must not
// re-serialize the final query (spaces and punctuation would change).
export function signSecsdkUrl(value, uifid, timestamp = Math.floor(Date.now() / 1000)) {
  const url = new URL(value);
  const pairs = [...url.searchParams].filter(([name]) => !["timestamp", "x-secsdk-web-signature"].includes(name));
  if (!pairs.some(([name]) => name === "uifid") && uifid) pairs.push(["uifid", uifid]);
  pairs.push(["timestamp", String(timestamp)]);
  const query = pairs.map(([name, item]) => `${name}=${encodeURIComponent(item)}`).join("&");
  const id = pairs.find(([name]) => name === "uifid")?.[1] ?? uifid ?? "";
  const signature = createHash("md5").update(`${id}_${timestamp}_A96D855A08C0A9707F8BEF0D9A527E4E_${query}`).digest("hex");
  return `${url.origin}${url.pathname}?${query}&x-secsdk-web-signature=${signature}`;
}
