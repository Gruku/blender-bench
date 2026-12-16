import type { Metadata } from "next";
import VisitTracker from "@/components/VisitTracker";
import { SITE_URL } from "@/lib/site";
import { BRAND, pageMetadata } from "@/lib/seo";
import "./globals.css";
import "./bench.css";
import "./era-b4.css";
import "./scene-picker.css";
import "./era-ng.css";
import "./era-b8.css";
import "./charts.css";
import "./transcript-inspector.css";

export const metadata: Metadata = {
  ...pageMetadata({ path: "./" }),
  metadataBase: new URL(SITE_URL),
  applicationName: BRAND,
  keywords: ["BlenderBench AI", "Blender AI benchmark", "LLM benchmark", "AI 3D modeling", "Blender MCP", "leaderboard"],
  robots: { index: true, follow: true },
  ...(process.env.GOOGLE_SITE_VERIFICATION
    ? { verification: { google: process.env.GOOGLE_SITE_VERIFICATION } }
    : {}),
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}<VisitTracker /></body>
    </html>
  );
}
