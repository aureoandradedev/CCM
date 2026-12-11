import { redirect } from "next/navigation";

const DEV_PROJECT_ID = "xzvgukvmodlrujnnkfbc";

export default function SandboxLayout({ children }: { children: React.ReactNode }) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  if (!url.includes(DEV_PROJECT_ID)) redirect("/admin");
  return <>{children}</>;
}
