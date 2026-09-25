import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

const excluded = new BlockList();
const excludedV6 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]
] as const) excluded.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fe80::", 10], ["ff00::", 8]] as const) excludedV6.addSubnet(address, prefix, "ipv6");

export function isAllowedModelAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !excluded.check(address, "ipv4") : family === 6 && !excludedV6.check(address, "ipv6");
}

export function assertModelUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("模型服务地址无效。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("请填写不含凭据或查询参数的 HTTPS Base URL。");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || (!isIP(host) && !host.includes("."))
    || (isIP(host) && !isAllowedModelAddress(host))) {
    throw new Error("中转站需使用 HTTPS 服务地址，不支持本机回环或特殊网络地址。");
  }
  return url;
}

/** Resolve the explicitly trusted relay at socket creation; block local/metadata targets and pin the result. */
export const modelLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(({ address }) => !isAllowedModelAddress(address))) {
      callback(new Error("模型服务地址无法安全连接。"), [], undefined);
      return;
    }
    if (typeof options === "object" && options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

/** A narrow HTTPS GET/POST transport for explicitly selected relay endpoints. No redirects. */
export const relayModelFetch: typeof fetch = async (input, init) => {
  if (typeof input !== "string" && !(input instanceof URL)) throw new Error("模型请求无效。");
  const url = assertModelUrl(String(input));
  if (init?.method && !["GET", "POST"].includes(init.method)) throw new Error("模型请求无效。");
  if (init?.body !== undefined && init.body !== null && typeof init.body !== "string") throw new Error("模型请求无效。");
  if (init?.signal?.aborted) throw new Error("模型请求已取消。");
  return new Promise<Response>((resolve, reject) => {
    const headers = new Headers(init?.headers);
    headers.set("accept-encoding", "identity");
    const req = request(url, {
      method: init?.method ?? "GET", headers: Object.fromEntries(headers),
      signal: init?.signal ?? undefined, lookup: modelLookup, agent: false
    }, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy(); reject(new Error("中转站发生重定向，请直接填写最终 Base URL。")); return;
      }
      try {
        const resultHeaders = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (value !== undefined) resultHeaders.set(key, Array.isArray(value) ? value.join(", ") : value);
        }
        const status = response.statusCode ?? 502;
        if (status < 200 || status > 599) throw new Error("Invalid response status");
        if ([204, 205, 304].includes(status)) response.resume();
        resolve(new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers: resultHeaders }));
      } catch {
        // Node accepts some responses that Fetch cannot represent. Contain the
        // conversion failure here rather than throwing out of the socket callback.
        response.destroy();
        reject(new Error("模型服务响应无效。"));
      }
    });
    req.once("error", () => reject(new Error("无法连接模型服务。")));
    req.end(init?.body ?? undefined);
  });
};
