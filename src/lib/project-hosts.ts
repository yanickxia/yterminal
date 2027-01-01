import { useMemo } from "react";
import { useHostStore, type HostStatus } from "../stores/host-store";
import { isWeb } from "./platform";

export interface ProjectHost {
  id: string;
  name: string;
  status: HostStatus;
}

export function useProjectHosts(): ProjectHost[] {
  const profiles = useHostStore((s) => s.profiles);
  const runtime = useHostStore((s) => s.runtime);
  return useMemo<ProjectHost[]>(
    () => [
      { id: "local", name: isWeb ? "Docker" : "Local", status: "online" },
      ...profiles.map((profile) => ({
        id: profile.id,
        name: profile.name || profile.sshTarget || "Remote",
        status: runtime[profile.id]?.status ?? "offline",
      })),
    ],
    [profiles, runtime],
  );
}

export function projectHost(hosts: ProjectHost[], id: string): ProjectHost {
  return hosts.find((h) => h.id === id) ?? { id, name: "Removed host", status: "offline" };
}
