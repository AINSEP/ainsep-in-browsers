// Follows the cursor of browser_snapshot, so a caller sees the whole outline. A long frame appears once per reply.
export async function wholeOutline(snapshot) {
  let read = await snapshot({});
  const frames = [...read.frames];
  while (read.nextCursor) {
    read = await snapshot({ cursor: read.nextCursor });
    frames.push(...read.frames);
  }
  return { ...read, frames };
}
