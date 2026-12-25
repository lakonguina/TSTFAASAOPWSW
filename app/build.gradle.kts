import java.io.FileInputStream
import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application") // Kotlin intégré depuis AGP 9
}

val hasGoogleServices = file("google-services.json").exists()
if (hasGoogleServices) {
    apply(plugin = "com.google.gms.google-services")
}
val sentryDsn = (project.findProperty("sentryDsn") as String?)
    ?: System.getenv("SENTRY_DSN")
    ?: ""

// Secrets de signature chargés depuis keystore.properties (hors git).
// Absent (ex. clone sans secrets) -> build release non signé, sans planter.
val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.exists()) FileInputStream(keystorePropsFile).use { load(it) }
}
val hasReleaseKeystore = keystoreProps.getProperty("storeFile") != null

android {
    namespace = "com.dorabora"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.dorabora"
        minSdk = 26
        targetSdk = 34
        // En CI : ./gradlew assembleRelease -PversionCode=41 (dérivé du tag vN).
        versionCode = (project.findProperty("versionCode") as String?)?.toIntOrNull() ?: 41
        versionName = ((project.findProperty("versionCode") as String?)?.toIntOrNull() ?: 41).toString()
        buildConfigField("String", "SENTRY_DSN", "\"${sentryDsn.replace("\"", "\\\"")}\"")

        // Bibliothèques natives Rust (dorabora_core_ffi) : arm64 pour le téléphone réel,
        // x86_64 ajouté en debug uniquement pour l'émulateur.
        ndk { abiFilters += "arm64-v8a" }
    }

    signingConfigs {
        if (hasReleaseKeystore) {
            create("release") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            ndk { abiFilters += "x86_64" } // émulateur, debug seulement
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = if (hasReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true // expose BuildConfig.VERSION_CODE à l'updater
    }

    // Tests unitaires JVM (JUnit) tournant sur le cœur Rust en mémoire.
    testOptions {
        unitTests.isReturnDefaultValues = true
        unitTests.all {
            it.systemProperty(
                "jna.library.path",
                rootProject.file("target/debug").absolutePath,
            )
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

configurations.all {
    resolutionStrategy {
        // Align kotlin-stdlib with AGP 9.1's bundled Kotlin 2.2 compiler (GeckoView itself is pure Java).
        force(
            "org.jetbrains.kotlin:kotlin-stdlib:2.2.10",
            "org.jetbrains.kotlin:kotlin-stdlib-jdk7:2.2.10",
            "org.jetbrains.kotlin:kotlin-stdlib-jdk8:2.2.10",
        )
    }
}

dependencies {
    // Coquille système Android minimale : Activity, WindowInsets, PullToRefresh,
    // WebViewAssetLoader pour le shell UI local, et moteur complet Mozilla GeckoView 162
    // (compatibilité Google OAuth 100% + WebExtensions partagées avec PC, 0 build C++).
    val geckoViewVersion = "162.0.20261218144139"
    val includeEmulatorAbis = (project.findProperty("includeEmulatorAbis") as String?) == "true"
    if (includeEmulatorAbis) {
        implementation("org.mozilla.geckoview:geckoview:$geckoViewVersion")
    } else {
        implementation("org.mozilla.geckoview:geckoview-arm64-v8a:$geckoViewVersion")
    }
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.fragment:fragment-ktx:1.8.6") // overrides transitive 1.0.0 from play-services-base
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
    implementation("androidx.webkit:webkit:1.12.1")

    // Shared Rust CORE bindings via UniFFI + JNA.
    implementation("net.java.dev.jna:jna:5.15.0@aar")

    // Firebase Auth (Google Sign-In via Jetpack Credential Manager) + Sentry observability.
    // Pinned to BoM 34.x (Kotlin 2.2 metadata compatible with AGP 9.1 bundled Kotlin compiler).
    implementation(platform("com.google.firebase:firebase-bom:34.19.0"))
    implementation("com.google.firebase:firebase-auth")
    implementation("androidx.credentials:credentials:1.5.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.5.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    implementation("io.sentry:sentry-android:8.69.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("net.java.dev.jna:jna:5.15.0")
}

val syncGeckoExtensionAssets by tasks.registering(Exec::class) {
    description = "Compiles shared PC/Android WebExtension cosmetics into app/src/main/assets/gecko_extension"
    workingDir = rootProject.projectDir
    commandLine("python3", rootProject.file("scripts/compile-cosmetics.py").absolutePath)
}

tasks.named("preBuild") {
    dependsOn(syncGeckoExtensionAssets)
}
