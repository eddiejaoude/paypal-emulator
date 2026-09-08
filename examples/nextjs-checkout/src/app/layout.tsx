import type { Metadata } from "next";

import "@/app/globals.css";

export const metadata: Metadata = {
  title: "Cedar & Finch checkout demo",
  description:
    "An independent Next.js storefront demonstrating a local PayPal Studio checkout.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
