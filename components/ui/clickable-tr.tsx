"use client";

import { useRouter } from "next/navigation";

interface Props {
  href: string;
  children: React.ReactNode;
  className?: string;
}

export function ClickableTr({ href, children, className }: Props) {
  const router = useRouter();
  return (
    <tr
      className={`cursor-pointer ${className ?? ""}`}
      onClick={() => router.push(href)}
    >
      {children}
    </tr>
  );
}
