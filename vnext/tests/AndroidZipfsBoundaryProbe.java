// Synthetic trusted fixture only. No writes, network, or host fallback.
import java.nio.file.*;
import java.io.*;
import java.util.Map;
public class AndroidZipfsBoundaryProbe {
    public static void main(String[] args) throws Exception {
        if (args.length != 1) throw new IllegalArgumentException("expected one pinned jar");
        Path jar = Path.of(args[0]).toAbsolutePath().normalize();
        boolean readClass = false;
        try (FileSystem fs = FileSystems.newFileSystem(jar, Map.of())) {
            try (DataInputStream in = new DataInputStream(Files.newInputStream(fs.getPath("/android/app/Activity.class")))) {
                if (in.readInt() != 0xcafebabe) throw new IOException("Invalid Android class");
                readClass = true;
                System.out.println("ANDROID_ZIPFS_READ_CLASS_OK");
            }
        } catch (AccessDeniedException e) {
            if (!readClass || e.getFile() == null || !Path.of(e.getFile()).equals(jar)) throw e;
            boolean close=false, realPath=false, provider=false;
            for (StackTraceElement frame : e.getStackTrace()) {
                close |= frame.getClassName().equals("jdk.nio.zipfs.ZipFileSystem") && frame.getMethodName().equals("close");
                realPath |= frame.getClassName().equals("sun.nio.fs.WindowsPath") && frame.getMethodName().equals("toRealPath");
                provider |= frame.getClassName().equals("jdk.nio.zipfs.ZipFileSystemProvider") && frame.getMethodName().contains("removeFileSystem");
            }
            if (!close || !realPath || !provider) throw e;
            System.out.println("ANDROID_ZIPFS_CLOSE_REALPATH_ACCESS_DENIED");
            return;
        }
        throw new IllegalStateException("Expected exact Windows ZipFS close denial was not reproduced");
    }
}
