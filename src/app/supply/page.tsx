import type { Metadata } from "next";
import { harnessClient } from "@/lib/harness/client";
import { SUPPLY_DASHBOARD_CSS } from "@/generated/supply-dashboard/index.ts";
import book from "@/generated/supply-dashboard-book.json";
import { harnessTransport, loadSupplyPage } from "@/lib/supply/load";

export const metadata: Metadata = {
  title: "SALT supply | CitrateScan",
  description: "Circulating supply and release calendar of SALT, with the source of every figure.",
};

// Reads live chain state on every request.
export const dynamic = "force-dynamic";

export default async function SupplyPage() {
  const page = await loadSupplyPage({
    book,
    // Data source: live Citrate JSON-RPC via the read-only harness client.
    transport: harnessTransport(harnessClient()),
    // No source covers every DAG block yet (X16 ask); the page shows the unavailable state.
    baseFeeBurned: null,
    // Beta: mainnet T0 is not set until its governance record exists.
    t0: null,
  });
  return (
    <main style={{ padding: "24px 0" }}>
      <style dangerouslySetInnerHTML={{ __html: SUPPLY_DASHBOARD_CSS }} />
      {page.kind === "ready" ? (
        <div dangerouslySetInnerHTML={{ __html: page.html }} />
      ) : (
        <section className="tsd">
          <h2>SALT supply</h2>
          <p role="status">{page.reason}</p>
        </section>
      )}
    </main>
  );
}
