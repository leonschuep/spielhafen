// Bei einem erneuten Versuch nur noch fehlende Belege hochladen.
// Die Reihenfolge der Uploads muss für denselben Vorgang gleich bleiben.
export async function saveEntryWithReceipt(progress, createEntry, uploadReceipt) {
  const uploads = Array.isArray(uploadReceipt) ? uploadReceipt : uploadReceipt ? [uploadReceipt] : [];
  progress.completedUploads ||= [];
  if (!progress.saved) {
    await createEntry();
    progress.saved = true;
  }
  for (let index = 0; index < uploads.length; index++) {
    if (progress.completedUploads.includes(index)) continue;
    await uploads[index]();
    progress.completedUploads.push(index);
  }
}
