pluginManagement {
    repositories {
        val ci = System.getenv("GITHUB_ACTIONS") == "true" || System.getenv("CI") == "true"
        if (!ci) {
            maven { url = uri("https://maven.aliyun.com/repository/google") }
            maven { url = uri("https://maven.aliyun.com/repository/public") }
        }
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        val ci = System.getenv("GITHUB_ACTIONS") == "true" || System.getenv("CI") == "true"
        if (!ci) {
            maven { url = uri("https://maven.aliyun.com/repository/google") }
            maven { url = uri("https://maven.aliyun.com/repository/public") }
        }
        google()
        mavenCentral()
    }
}

rootProject.name = "mantra-key-android"
include(":app")
