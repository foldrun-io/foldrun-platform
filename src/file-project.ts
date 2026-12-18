// The Files API and the model door select and authorize the same project.
import { assertSafeName } from "../../foldrun-core/src/store.ts";
import { scopeAllows, type Scope } from "./scope.ts";

export const PROJECT_HEADER = "anthropic-workspace-id";

export class FileRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function fileProject(scope: Scope, header: string | null | undefined): string {
  const project = header?.trim() || (scope?.length === 1 ? scope[0] : null);
  if (!project) {
    throw new FileRequestError(400, `name the project with the ${PROJECT_HEADER} header (its name): this key reaches ${scope === null ? "every project of the organization" : `${scope.length} projects`}`);
  }
  if (!scopeAllows(scope, project)) throw new FileRequestError(403, "this project is not one you were given access to");
  try {
    assertSafeName(project, "workspace");
  } catch {
    throw new FileRequestError(400, "invalid project name — kebab-case only");
  }
  return project;
}

export function fileNotFound(id: string): FileRequestError {
  return new FileRequestError(404, `File \`${id.slice(0, 80)}\` not found.`);
}
