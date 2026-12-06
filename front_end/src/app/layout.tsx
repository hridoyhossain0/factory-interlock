import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Factory Interlock Operator Console",
  description: "Operator console for factory junction traffic control",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
