/**
 * The files behind `/api/classroom-media/<id>/(media|audio)/...`: what the agent
 * runtime writes (`classroom-media-bytes.ts`) and what earlier versions wrote.
 */
import { promises as fs } from 'fs';
import path from 'path';

import {
  CLASSROOMS_DIR,
  classroomMediaMimeType,
  isValidClassroomId,
} from '@/lib/server/classroom-storage';
import { readStageAccessIncludingDeleted } from '@/lib/server/stage-access';

export interface ClassroomMediaFile {
  path: string;
  size: number;
  contentType: string;
}

/** The file, or null when there is none to serve. `segments` start with `media` or `audio`. */
export async function findClassroomMedia(
  classroomId: string,
  segments: readonly string[],
): Promise<ClassroomMediaFile | null> {
  // Media reads are capability-by-id. Only a tombstone revokes that
  // capability; legacy media folders may have no database row.
  const access = await readStageAccessIncludingDeleted(classroomId);
  if (access !== null && access.deletedAt !== null) return null;
  try {
    // Resolve symlinks and verify the real path stays within the classroom dir.
    const base = path.resolve(CLASSROOMS_DIR, classroomId);
    const file = await fs.realpath(path.join(CLASSROOMS_DIR, classroomId, ...segments));
    if (!file.startsWith(base + path.sep)) return null;
    const stat = await fs.stat(file);
    if (!stat.isFile()) return null;
    const contentType =
      classroomMediaMimeType(path.extname(file).toLowerCase()) ?? 'application/octet-stream';
    return { path: file, size: stat.size, contentType };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const ADDRESS = /^\/api\/classroom-media\/([^/]+)\/(media|audio)\/([^/]+)$/;

/**
 * The file a course names by `address`: relative, or absolute on whatever origin
 * the app had when the address was written. Null for any other address.
 */
export async function classroomMediaAt(address: string): Promise<ClassroomMediaFile | null> {
  if (!address.includes('/api/classroom-media/')) return null;
  try {
    const match = ADDRESS.exec(new URL(address, 'http://localhost').pathname);
    if (!match) return null;
    const [classroomId, folder, name] = match.slice(1).map(decodeURIComponent) as [
      string,
      string,
      string,
    ];
    if (!isValidClassroomId(classroomId) || name === '..' || /[/\\\0]/.test(name)) return null;
    return await findClassroomMedia(classroomId, [folder, name]);
  } catch (error) {
    // Not a readable address.
    if (error instanceof URIError || error instanceof TypeError) return null;
    throw error;
  }
}
