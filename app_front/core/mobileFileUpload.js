/** One dispatch shared by native shares and the existing attachment picker. */
export async function uploadAttachment(file, { image, video, generic }) {
  if (file.type.startsWith('image/')) return image(file);
  if (file.type.startsWith('video/') && video) return video(file);
  return generic(file);
}
