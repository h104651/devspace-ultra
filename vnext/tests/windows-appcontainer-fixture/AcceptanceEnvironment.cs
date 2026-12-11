using System.Runtime.InteropServices;

// Distinguishes disposable GitHub-hosted CI from an explicit local ARM64
// acceptance run without spoofing GITHUB_ACTIONS or RUNNER_ENVIRONMENT.
// Local mode strictly forbids host-wide DACL leases (FixtureNulLease / FixtureDosPathLease).
internal static class AcceptanceEnvironment {
    internal static string RequireAuthorizedMode(out string tempRoot) {
        if (!OperatingSystem.IsWindows()) {
            throw new InvalidOperationException("Windows acceptance environment required.");
        }
        bool isGithubActions = Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true";
        bool isGithubHosted = Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") == "github-hosted";
        bool isLocalOptIn = Environment.GetEnvironmentVariable("DSU_LOCAL_ACCEPTANCE") == "1";

        if (isGithubActions && isGithubHosted && !isLocalOptIn) {
            string runnerTemp = Environment.GetEnvironmentVariable("RUNNER_TEMP")
                ?? throw new InvalidDataException("Hosted temp required");
            tempRoot = Path.GetFullPath(runnerTemp);
            return "github-hosted";
        }
        if (isLocalOptIn && !isGithubActions && !isGithubHosted) {
            if (RuntimeInformation.ProcessArchitecture != Architecture.Arm64) {
                throw new InvalidOperationException("Local acceptance mode requires native Windows ARM64.");
            }
            string localTemp = Environment.GetEnvironmentVariable("DSU_LOCAL_ACCEPTANCE_TEMP")
                ?? throw new InvalidDataException("Local acceptance temp directory required");
            if (!Path.IsPathFullyQualified(localTemp) || !Directory.Exists(localTemp)) {
                throw new InvalidDataException("Local acceptance temp directory missing or relative");
            }
            tempRoot = Path.GetFullPath(localTemp);
            return "local-arm64";
        }
        throw new InvalidOperationException("Disposable GitHub-hosted Windows runner or explicit DSU_LOCAL_ACCEPTANCE=1 required.");
    }
}
