"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { watchVisibleRefresh } from "@/lib/visible-refresh";

export function StatusRefresh() {
  const router = useRouter();
  useEffect(() => watchVisibleRefresh(document, window, () => router.refresh()), [router]);
  return null;
}
