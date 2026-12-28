// ─────────────────────────────────────────────
// Google Drive Sync Wrong-Folder Guard
// ─────────────────────────────────────────────
// Prevents silently creating a duplicate empty "Magpie" folder in Google Drive
// when a previously synced library loses its cached driveFolderId (e.g. after
// renaming the folder in Drive, reinstalling, or clearing storage).

export function assertSafeDriveFolderCreation(
  folderName: string,
  knownDriveFileCount: number,
  allowCreateDuplicate: boolean = false
): void {
  if (allowCreateDuplicate || knownDriveFileCount <= 0) return;
  throw new Error(
    `Drive folder "${folderName}" was not found, yet ${knownDriveFileCount} local document(s) already reference Drive files. ` +
    `If you renamed or moved the folder in Google Drive, update Drive Folder Name in Settings (or restore it from Trash) so Magpie does not create a duplicate empty folder.`
  );
}
