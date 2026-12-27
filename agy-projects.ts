import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  bytesToUtf8,
  decodeProtoFields,
  defaultRealpath,
  encodeProtoLengthDelimited,
  fileUriToPath,
  isEnoent,
  normalizePathKey,
  updateTrajectoryMetadata,
  type ProtoField,
  type SqliteDatabaseClass,
} from "./agy-fork.ts";
import { atomicWriteFile, readBoundedRegularFile } from "./runtime-primitives.ts";

export const BB_ANTIGRAVITY_PROJECT_DIR_ENV = "BB_ANTIGRAVITY_PROJECT_DIR";
export const BB_ANTIGRAVITY_CREATE_PROJECT_ENV = "BB_ANTIGRAVITY_CREATE_PROJECT";
export const BB_ANTIGRAVITY_PROJECT_LOOKUP_FAILED_ENV = "BB_ANTIGRAVITY_PROJECT_LOOKUP_FAILED";

export interface AgyProjects {
  /** Returns the thread's project, or `undefined` for the default one. Throws when it is unknown. */
  find(): string | undefined;
  /** Stores the project in a conversation that no `agy` process holds. Returns `false` when it does not exist. */
  assign(sessionId: string, projectId: string | undefined): boolean;
}

export function createAgyProjects({ geminiDir, appDataDir, Database, log, env = process.env }: {
  geminiDir: string;
  appDataDir: string;
  Database: SqliteDatabaseClass;
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}): AgyProjects {
  const directory = env[BB_ANTIGRAVITY_PROJECT_DIR_ENV];
  const open = env[BB_ANTIGRAVITY_CREATE_PROJECT_ENV] === "1" ? openAgyProject : findAgyProject;
  const lookupFailed = Boolean(env[BB_ANTIGRAVITY_PROJECT_LOOKUP_FAILED_ENV]);
  return {
    find() {
      if (lookupFailed) throw new Error("BB could not look up the folder of this thread's project, so its Antigravity permission rules are unknown. Send the message again.");
      return directory ? open(geminiDir, directory, log) : undefined;
    },
    assign: (sessionId, projectId) => assignAgyConversationProject(appDataDir, sessionId, projectId, Database),
  };
}

const TRAJECTORY_PROJECT_FIELD = 18;
const DEFAULT_PROJECT_ID = "default-cli-project";

function rewriteTrajectoryMetadataProject(blob: Uint8Array, projectId: string): Uint8Array | null {
  const fields = decodeProtoFields(blob);
  if (fields === null || fields.length === 0) throw new Error("the conversation metadata is malformed");
  const isProject = (field: ProtoField) => field.fieldNumber === TRAJECTORY_PROJECT_FIELD && field.wireType === 2;
  const current = fields.filter(isProject).map(field => bytesToUtf8(field.value));
  if (current.length === 1 && current[0] === projectId) return null;
  return Buffer.concat([
    ...fields.filter(field => !isProject(field)).map(field => field.raw),
    encodeProtoLengthDelimited(TRAJECTORY_PROJECT_FIELD, Buffer.from(projectId, "utf8")),
  ]);
}

/**
 * Stores `projectId`, or agy's default project, in a conversation. `agy` applies no project rules to
 * a loaded conversation without a stored project or with the id of a deleted one. An `agy` process
 * that already holds the conversation keeps the previous project until the session is closed and resumed.
 * Returns `false` when the conversation does not exist, and throws when the project cannot be stored.
 */
export function assignAgyConversationProject(
  appDataDir: string,
  sessionId: string,
  projectId: string | undefined,
  Database: SqliteDatabaseClass,
): boolean {
  const result = updateTrajectoryMetadata(appDataDir, sessionId, Database, blob => rewriteTrajectoryMetadataProject(blob, projectId ?? DEFAULT_PROJECT_ID));
  if (result === "empty") throw new Error("the conversation has no saved metadata");
  return result !== "missing";
}

const MAX_PROJECT_BYTES = 1024 * 1024;

function canonicalPath(path: string): string {
  return normalizePathKey(defaultRealpath(path) ?? path, process.platform);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function projectFolders(project: unknown): string[] {
  const projectResources = asRecord(asRecord(project)?.projectResources);
  const resources = projectResources?.resources;
  if (!Array.isArray(resources)) return [];
  const folders: string[] = [];
  for (const item of resources) {
    const resource = asRecord(item);
    const gitFolder = asRecord(resource?.gitFolder);
    const uri = typeof resource?.folderUri === "string"
      ? resource.folderUri
      : typeof gitFolder?.folderUri === "string"
        ? gitFolder.folderUri
        : null;
    if (!uri) continue;
    const path = fileUriToPath(uri, process.platform);
    if (path !== null) folders.push(path);
  }
  return folders;
}

interface ProjectScan {
  id?: string;
  names: string[];
  /** `false` when a project that could not be read may already list the folder. */
  complete: boolean;
  defaultProject: Record<string, unknown> | null;
}

function scanAgyProjects(projectsDir: string, directory: string, log: (message: string) => void): ProjectScan {
  const target = canonicalPath(directory);
  const scan: ProjectScan = { names: [], complete: true, defaultProject: null };
  try {
    scan.names = readdirSync(projectsDir).filter(name => name.endsWith(".json")).sort();
  } catch (error) {
    if (!isEnoent(error)) {
      scan.complete = false;
      log(`could not list Antigravity projects: ${error instanceof Error ? error.message : String(error)}`);
    }
    return scan;
  }
  for (const name of scan.names) {
    try {
      const read = readBoundedRegularFile(join(projectsDir, name), MAX_PROJECT_BYTES, { followSymlinks: true });
      if (!read.ok) throw new Error(read.reason);
      const project: unknown = JSON.parse(read.content);
      const id = asRecord(project)?.id;
      if (typeof id !== "string" || id.length === 0) continue;
      if (projectFolders(project).some(folder => canonicalPath(folder) === target)) return { ...scan, id };
      if (id === DEFAULT_PROJECT_ID) scan.defaultProject = asRecord(project);
    } catch (error) {
      scan.complete = false;
      log(`could not read Antigravity project ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return scan;
}

/**
 * Returns the id of an existing Antigravity project under `<geminiDir>/config/projects/` that lists
 * `directory` as one of its folders, or `undefined` if none matches. Strictly read-only.
 */
export function findAgyProject(
  geminiDir: string,
  directory: string,
  log: (message: string) => void = () => {},
): string | undefined {
  return scanAgyProjects(join(geminiDir, "config", "projects"), directory, log).id;
}

/**
 * Returns the project `findAgyProject` finds, or creates one for `directory` that starts with the
 * rules and settings of `default-cli-project`, so the move changes no permission decision. Returns
 * `undefined` when a project file is unreadable or the project cannot be written.
 */
export function openAgyProject(
  geminiDir: string,
  directory: string,
  log: (message: string) => void = () => {},
): string | undefined {
  const projectsDir = join(geminiDir, "config", "projects");
  const { id: existing, names, complete, defaultProject } = scanAgyProjects(projectsDir, directory, log);
  if (existing !== undefined || !complete) return existing;
  // Threads that start at the same time derive the same id and write the same file.
  const id = createHash("sha256").update(canonicalPath(directory)).digest("hex")
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-8$3-8$4-$5");
  // The user has removed the folder from the project created for it.
  if (names.includes(`${id}.json`)) return undefined;
  try {
    if (!statSync(directory).isDirectory()) return undefined;
    atomicWriteFile(join(projectsDir, `${id}.json`), `${JSON.stringify({
      id,
      name: basename(directory) || directory,
      projectResources: { resources: [{ folderUri: pathToFileURL(directory).href }] },
      permissionGrants: defaultProject?.permissionGrants,
      settings: defaultProject?.settings,
    }, null, 2)}\n`);
    log(`created Antigravity project ${id} for ${directory}`);
    return id;
  } catch (error) {
    log(`could not create an Antigravity project for ${directory}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
