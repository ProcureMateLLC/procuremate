import { redirect } from 'next/navigation';

/**
 * The standalone Camera Helper download is retired: Desktop is the only way the
 * camera runtime ships, and no standalone release is published. Old bookmarks
 * and links land on the Desktop install page instead.
 */
export default function CameraDownloadPage(): never {
  redirect('/desktop');
}
