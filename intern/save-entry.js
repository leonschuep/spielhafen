// Die Ausgabe wird bei einem fehlgeschlagenen Beleg-Upload nicht erneut gebucht.
export async function saveEntryWithReceipt(progress, createEntry, uploadReceipt) {
  if (!progress.saved) {
    await createEntry();
    progress.saved = true;
  }
  if (uploadReceipt) await uploadReceipt();
}
