import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertModelUrl, isAllowedModelAddress, modelLookup, relayModelFetch } from "../src/main/modelFetch";
import { modelEndpoint } from "../src/main/modelEndpoint";

const network = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns", () => ({ lookup: network.lookup }));
vi.mock("node:https", () => ({ request: network.request }));
beforeEach(() => { vi.clearAllMocks(); });

describe("custom model endpoint boundary", () => {
  it("preserves a relay path and port and does not silently append provider-specific prefixes", () => {
    expect(modelEndpoint("openai", "https://relay.example:8443/gateway/v1/")).toBe("https://relay.example:8443/gateway/v1");
    expect(modelEndpoint("anthropic", "https://relay.example/custom")).toBe("https://relay.example/custom");
    expect(modelEndpoint("anthropic", "https://api.anthropic.com")).toBe("https://api.anthropic.com/v1");
  });
  it.each(["file:///tmp/config", "http://relay.example/v1", "https://user:secret@relay.example/v1", "https://relay.example/v1?key=secret", "https://relay.example/v1#fragment", "https://localhost/v1", "https://localhost./v1", "https://127.1/v1", "https://0x7f000001/v1", "https://[::1]/v1", "https://[::ffff:127.0.0.1]/v1"])("rejects unsafe endpoint %s", (url) => {
    expect(() => assertModelUrl(url)).toThrow();
  });
  it.each(["127.0.0.1", "169.254.169.254", "100.64.0.1", "::1", "fe80::1", "::ffff:127.0.0.1"])("rejects local or special DNS result %s", (address) => {
    expect(isAllowedModelAddress(address)).toBe(false);
  });
  it("allows explicitly selected corporate HTTPS relays using private addresses", () => {
    expect(modelEndpoint("openai", "https://modelhub-bridge.byted.org/v1")).toBe("https://modelhub-bridge.byted.org/v1");
    expect(isAllowedModelAddress("10.8.6.67")).toBe(true);
    expect(isAllowedModelAddress("fdbd:dc02:fe:200e::1")).toBe(true);
    expect(isAllowedModelAddress("192.168.1.10")).toBe(true);
  });
  it("pins the validated address in the actual socket lookup and rejects mixed allowed/blocked results", () => {
    const callback = vi.fn();
    network.lookup.mockImplementationOnce((_host, _options, next) => next(null, [{ address: "8.8.8.8", family: 4 }]));
    modelLookup("relay.example", {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "8.8.8.8", 4);
    network.lookup.mockImplementationOnce((_host, _options, next) => next(null, [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]));
    modelLookup("relay.example", { all: true }, callback);
    expect(callback.mock.calls[1][0]).toBeInstanceOf(Error);
  });
  it("streams an HTTPS response with the guarded socket lookup and no connection reuse", async () => {
    const req = Object.assign(new EventEmitter(), { end: vi.fn() });
    network.request.mockImplementationOnce((_url, options, next) => {
      expect(options.lookup).toBe(modelLookup);
      expect(options.agent).toBe(false);
      const response = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-type": "text/event-stream" } });
      queueMicrotask(() => { next(response); response.end("data: complete\n\n"); });
      return req;
    });
    const response = await relayModelFetch("https://relay.example/v1/responses", { method: "POST", body: "{}", headers: { authorization: "Bearer synthetic" } });
    expect(await response.text()).toBe("data: complete\n\n");
    expect(req.end).toHaveBeenCalledWith("{}");
  });
  it("rejects redirects without forwarding credentials to the next host", async () => {
    const req = Object.assign(new EventEmitter(), { end: vi.fn() });
    network.request.mockImplementationOnce((_url, _options, next) => {
      const response = Object.assign(new PassThrough(), { statusCode: 302, headers: { location: "https://another.example" } });
      queueMicrotask(() => next(response));
      return req;
    });
    await expect(relayModelFetch("https://relay.example/v1")).rejects.toThrow("重定向");
    expect(network.request).toHaveBeenCalledTimes(1);
  });
  it("does not start a cancelled request", async () => {
    await expect(relayModelFetch("https://relay.example/v1", { signal: AbortSignal.abort() })).rejects.toThrow("取消");
    expect(network.request).not.toHaveBeenCalled();
  });
  it.each([600, 999])("contains a relay's invalid Fetch status %s inside the request promise", async (statusCode) => {
    const req = Object.assign(new EventEmitter(), { end: vi.fn() });
    const response = Object.assign(new PassThrough(), { statusCode, headers: {} });
    let deliver!: () => void;
    network.request.mockImplementationOnce((_url, _options, next) => {
      deliver = () => next(response);
      return req;
    });
    const pending = relayModelFetch("https://relay.example/v1");
    const rejected = expect(pending).rejects.toThrow("模型服务响应无效");
    expect(deliver).not.toThrow();
    await rejected;
    expect(response.destroyed).toBe(true);
  });
});
