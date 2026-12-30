import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

// The transport that fetches a client's metadata document. These tests replace
// the network with a fake fetch, so nothing leaves the test.

afterEach(() => vi.restoreAllMocks());

function fakeNetwork(response: Response) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

describe("CIMD metadata fetcher", () => {
  it("fetches a public https metadata document without following redirects", async () => {
    const network = fakeNetwork(Response.json({ client_name: "Example" }));
    const response = await fetchClientMetadataResource("https://client.example.com/client.json");
    expect(response.status).toBe(200);
    // The fetch must be told not to follow a redirect.
    const sent = network.mock.calls[0]?.[1];
    expect(sent?.redirect).toBe("manual");
  });

  // The five redirects the step asks about, and the other two 3xx answers that
  // also send a client somewhere else. All are refused.
  for (const status of [301, 302, 303, 307, 308, 300, 305]) {
    it(`refuses a ${status} redirect`, async () => {
      fakeNetwork(new Response(null, { status, headers: { location: "https://elsewhere.example/" } }));
      await expect(
        fetchClientMetadataResource("https://client.example.com/client.json"),
      ).rejects.toThrow(/redirect/);
    });
  }

  it("lets 304 Not Modified through, because the plugin revalidates with If-None-Match", async () => {
    fakeNetwork(new Response(null, { status: 304 }));
    const response = await fetchClientMetadataResource("https://client.example.com/client.json", {
      headers: { "If-None-Match": '"abc"' },
    });
    expect(response.status).toBe(304);
  });

  const refusedUrls: [string, string][] = [
    ["http instead of https", "http://client.example.com/client.json"],
    ["credentials in the URL", "https://user:secret@client.example.com/client.json"],
    ["a port other than 443", "https://client.example.com:8443/client.json"],
    ["an IPv4 address", "https://93.184.216.34/client.json"],
    ["an IPv6 address", "https://[2606:2800:220:1:248:1893:25c8:1946]/client.json"],
    ["a single-label name", "https://intranet/client.json"],
    ["an internal name", "https://printer.local/client.json"],
    ["localhost written with a final dot", "https://localhost./client.json"],
    ["a number written as an address", "https://2130706433/client.json"],
  ];
  for (const [label, url] of refusedUrls) {
    it(`refuses ${label}`, async () => {
      const network = fakeNetwork(Response.json({}));
      await expect(fetchClientMetadataResource(url)).rejects.toThrow(/refused/);
      // It must refuse before any request is made.
      expect(network).not.toHaveBeenCalled();
    });
  }

  it("sends no cookies or credentials to the client's address", async () => {
    const network = fakeNetwork(Response.json({}));
    await fetchClientMetadataResource("https://client.example.com/client.json", {
      headers: { Authorization: "Bearer secret", Cookie: "session=secret", Accept: "application/json" },
    });
    const sent = network.mock.calls[0]?.[0] as Request;
    expect(sent.headers.get("authorization")).toBeNull();
    expect(sent.headers.get("cookie")).toBeNull();
    expect(sent.headers.get("accept")).toBe("application/json");
  });

  it("refuses methods other than GET and HEAD", async () => {
    const network = fakeNetwork(Response.json({}));
    await expect(
      fetchClientMetadataResource("https://client.example.com/client.json", { method: "POST" }),
    ).rejects.toThrow(/method POST/);
    expect(network).not.toHaveBeenCalled();
  });
});
