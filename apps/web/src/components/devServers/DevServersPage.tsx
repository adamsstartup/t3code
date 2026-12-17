import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  bootedMachineDevices,
  groupOwnedServers,
  ownedServerRowKey,
  resolveStartTargetThread,
  sortScriptsForStart,
  startCandidateThreads,
} from "@t3tools/client-runtime/state/devServers";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthTerminalOperateScope,
  type DeviceSummary,
  type DiscoveredLocalServer,
  type EnvironmentId,
  type ProjectScript,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffectEvent, useLayoutEffect, useState } from "react";

import { isElectron } from "~/env";
import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useClientSettings, useEnvironmentSettings } from "~/hooks/useSettings";
import { usePendingProjectScriptLaunchStore } from "~/pendingProjectScriptLaunchStore";
import { useDiscoveredPortsState } from "~/portDiscoveryState";
import {
  deviceEnvironment,
  deviceHostProbeAtom,
  NO_DEVICE_PROBE_ATOM,
  useDeviceState,
} from "~/state/device";
import { useHiddenThreadKeys, useProjects, useEveryThreadShell } from "~/state/entities";
import { useEnvironment, useEnvironments } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  DEV_SERVERS_START_THREAD_BY_PROJECT_KEY,
  DevServersStartThreadByProjectSchema,
} from "./devServersStorage";
import {
  DevServersView,
  devServersDeviceKey,
  type DevServersEnvironmentSection,
  type StartProjectSection,
} from "./DevServersView";

function reportFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : String(error),
    }),
  );
}

function rememberStartThread(projectKey: string, threadId: ThreadId) {
  writeLocalStorageValue(
    DEV_SERVERS_START_THREAD_BY_PROJECT_KEY,
    (current) => ({ ...current, [projectKey]: threadId }),
    {},
    DevServersStartThreadByProjectSchema,
  );
}

export function DevServersPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments, isReady } = useEnvironments();
  const loaded = environments.filter((environment) => environment.serverConfig !== null);
  const [sectionById, setSectionById] = useState<
    ReadonlyMap<EnvironmentId, DevServersEnvironmentSection>
  >(() => new Map());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    label: "dev servers stop",
  });
  const shutdownDevice = useAtomCommand(deviceEnvironment.shutdown);

  const sections = loaded.flatMap((environment) => {
    const section = sectionById.get(environment.environmentId);
    return section ? [section] : [];
  });

  const reportSection = (
    environmentId: EnvironmentId,
    section: DevServersEnvironmentSection | null,
  ) =>
    setSectionById((current) => {
      if ((current.get(environmentId) ?? null) === section) return current;
      const next = new Map(current);
      if (section) next.set(environmentId, section);
      else next.delete(environmentId);
      return next;
    });

  const runBusy = <Result,>(key: string, action: () => Promise<Result>) => {
    setBusyKeys((current) => new Set(current).add(key));
    return action().finally(() =>
      setBusyKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      }),
    );
  };

  const stop = async (environmentId: EnvironmentId, server: DiscoveredLocalServer) => {
    const { pid } = server;
    const key = ownedServerRowKey(environmentId, server);
    if (pid === null || busyKeys.has(key)) return;
    const result = await runBusy(key, () =>
      stopServer({ environmentId, input: { pid, port: server.port } }),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not stop server`, squashAtomCommandFailure(result));
    }
  };

  const shutdown = async (environmentId: EnvironmentId, device: DeviceSummary) => {
    const key = devServersDeviceKey(environmentId, device);
    if (busyKeys.has(key)) return;
    const result = await runBusy(key, () =>
      shutdownDevice({
        environmentId,
        input: { hostId: device.hostId, deviceId: device.id, platform: device.platform },
      }),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not shut down device`, squashAtomCommandFailure(result));
    }
  };

  const start = (project: StartProjectSection, script: ProjectScript, threadId: ThreadId) => {
    const threadRef = scopeThreadRef(project.environmentId, threadId);
    rememberStartThread(project.key, threadId);
    usePendingProjectScriptLaunchStore.getState().request({ threadRef, scriptId: script.id });
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Dev servers breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="title of the page listing dev servers">Dev servers</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="expanded" className="min-h-full">
            {loaded.map((environment) => (
              <DevServersEnvironmentSource
                key={environment.environmentId}
                environmentId={environment.environmentId}
                label={environment.label}
                onSection={reportSection}
              />
            ))}
            <DevServersView
              sections={sections}
              environmentsReady={isReady}
              busyKeys={busyKeys}
              onStopServer={(environmentId, server) => void stop(environmentId, server)}
              onShutdownDevice={(environmentId, device) => void shutdown(environmentId, device)}
              onStartScript={start}
              onSelectStartThread={(project, threadId) =>
                rememberStartThread(project.key, threadId)
              }
            />
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}

/** Runs one environment's hooks and reports its section to the page; renders nothing. */
function DevServersEnvironmentSource(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onSection: (
    environmentId: EnvironmentId,
    section: DevServersEnvironmentSection | null,
  ) => void;
}) {
  const { environmentId, label } = props;
  const { servers, loaded: serversLoaded } = useDiscoveredPortsState(environmentId);
  const {
    state: deviceState,
    loaded: deviceStateLoaded,
    error: deviceStateError,
  } = useDeviceState(environmentId);
  useAtomMount(
    deviceStateLoaded && deviceState.hostStatus !== "disabled"
      ? deviceHostProbeAtom(environmentId)
      : NO_DEVICE_PROBE_ATOM,
  );
  const allProjects = useProjects();
  const allThreadShells = useEveryThreadShell();
  const hiddenThreadKeys = useHiddenThreadKeys();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const settings = useEnvironmentSettings(environmentId);
  const canStopServers = useAtomValue(
    previewEnvironment.stopLocalServer.permissionAtom(environmentId),
  );
  const supportsStop =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.localServerStop === true;
  const canShutdown = useAtomValue(deviceEnvironment.shutdown.permissionAtom(environmentId));
  const canStart = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const [startThreadByProject] = useLocalStorage(
    DEV_SERVERS_START_THREAD_BY_PROJECT_KEY,
    {},
    DevServersStartThreadByProjectSchema,
  );

  const projects = allProjects.filter((project) => project.environmentId === environmentId);
  const threadShells = allThreadShells.filter((thread) => thread.environmentId === environmentId);
  const startProjects = projects.flatMap((project): ReadonlyArray<StartProjectSection> => {
    if (project.isScratch === true) return [];
    const scripts = sortScriptsForStart(resolveProjectScripts(settings, project));
    if (scripts.length === 0) return [];
    const key = scopedProjectKey(scopeProjectRef(environmentId, project.id));
    const threads = startCandidateThreads(
      threadShells.filter((thread) => thread.projectId === project.id),
      hiddenThreadKeys,
    );
    const target = resolveStartTargetThread({
      threads,
      rememberedThreadId: startThreadByProject[key] ?? null,
    });
    return [
      {
        key,
        environmentId,
        projectId: project.id,
        projectName: project.title,
        settingsProjectKey: deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings),
        scripts,
        threads: threads.map((thread) => ({
          threadId: thread.id,
          title: thread.title,
          worktreePath: thread.worktreePath,
        })),
        targetThreadId: target?.id ?? null,
      },
    ];
  });
  const section: DevServersEnvironmentSection = {
    environmentId,
    label,
    loaded: serversLoaded && (deviceStateLoaded || deviceStateError !== null),
    serverGroups: groupOwnedServers({ environmentId, servers, threadShells, projects }),
    devices: bootedMachineDevices(deviceState),
    hostLabelById: new Map(deviceState.hosts.map((host) => [host.id, host.label])),
    canStop: canStopServers && supportsStop,
    canShutdown,
    canStart,
    projects: startProjects,
  };

  const reportSection = useEffectEvent(props.onSection);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each environment's hooks live in this child, so its section reaches the page's single view here, before paint
  useLayoutEffect(() => {
    reportSection(environmentId, section);
    return () => reportSection(environmentId, null);
  }, [environmentId, section]);

  return null;
}
