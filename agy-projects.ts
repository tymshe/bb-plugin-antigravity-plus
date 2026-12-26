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
  const lookupFailed = Boolean(env[BB_ANTIGRAVITY_PROJECT_LOOKUP_FAILED_ENV]);
  return {
    find() {
      if (lookupFailed) throw new Error("BB could not look up the folder of this thread's project, so its Antigravity permission rules are unknown. Send the message again.");
      return directory ? openAgyProject(geminiDir, directory, log) : undefined;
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

function projectFolders(project: any): string[] {
  const resources = project?.projectResources?.resources;
  if (!Array.isArray(resources)) return [];
  return resources
    .map(resource => resource?.folderUri ?? resource?.gitFolder?.folderUri)
    .filter(uri => typeof uri === "string")
    .map(uri => fileUriToPath(uri, process.platform))
    .filter(path => path !== null);
}

/**
 * Returns the Antigravity project that lists `directory` as one of its folders and creates it when
 * there is none, in the format of `agy --new-project`. Returns `undefined` when a project file is
 * unreadable, because it may already list the folder, or when the project cannot be written.
 */
export function openAgyProject(
  geminiDir: string,
  directory: string,
  log: (message: string) => void = () => {},
): string | undefined {
  const projectsDir = join(geminiDir, "config", "projects");
  const target = canonicalPath(directory);
  let names: string[] = [];
  try {
    names = readdirSync(projectsDir).filter(name => name.endsWith(".json")).sort();
  } catch (error) {
    if (!isEnoent(error)) {
      log(`could not list Antigravity projects: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
  let unreadable = false;
  for (const name of names) {
    try {
      const read = readBoundedRegularFile(join(projectsDir, name), MAX_PROJECT_BYTES, { followSymlinks: true });
      if (!read.ok) throw new Error(read.reason);
      const project = JSON.parse(read.content);
      if (typeof project?.id !== "string" || project.id.length === 0) continue;
      if (projectFolders(project).some(folder => canonicalPath(folder) === target)) return project.id;
    } catch (error) {
      unreadable = true;
      log(`could not read Antigravity project ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (unreadable) return undefined;
  // Threads that start at the same time derive the same id and write the same file.
  const id = createHash("sha256").update(target).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-8$3-8$4-$5");
  const name = `${id}.json`;
  if (names.includes(name)) return undefined;
  try {
    if (!statSync(directory).isDirectory()) return undefined;
    atomicWriteFile(join(projectsDir, name), `${JSON.stringify({
      id,
      name: basename(directory) || directory,
      projectResources: { resources: [{ folderUri: pathToFileURL(directory).href }] },
    }, null, 2)}\n`);
    return id;
  } catch (error) {
    log(`could not create an Antigravity project for ${directory}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
