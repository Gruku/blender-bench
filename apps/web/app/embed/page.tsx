// User intent: one place where the operator (or anyone) picks the widget options, sees it live and copies the iframe snippet.
import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import EmbedBuilder from "@/components/EmbedBuilder";
import { bootstrapTasks } from "@/lib/voteBooth";
import { SITE_URL } from "@/lib/site";
import "./builder.css";

export const dynamic = "force-dynamic";
export const metadata = pageMetadata({
  title: "Embed the blind vote",
  description: "Put the AI-versus-AI Blender vote on your own page with one iframe snippet.",
  path: "/embed",
});

export default function EmbedPage() {
  return (
    <>
      <div className="page">
        <Masthead active="about" />
        <h1 className="sr-only">Embed the BlenderBench AI vote on your page</h1>
      </div>
      <div className="bench-band">
        <EmbedBuilder tasks={bootstrapTasks()} siteUrl={SITE_URL} />
      </div>
      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
