pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        maven { url = uri("https://maven.mozilla.org/maven2/") }
        google()
        mavenCentral()
    }
}

rootProject.name = "Dorabora"
include(":app")
