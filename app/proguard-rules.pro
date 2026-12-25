# Keep file & line debug attributes for readable Sentry crash stacktraces
-keepattributes JavascriptInterface,*Annotation*,Signature,InnerClasses,EnclosingMethod,SourceFile,LineNumberTable

# Keep @JavascriptInterface methods exposed to the Lit WebUI shell
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.dorabora.AndroidUiBridge { *; }

# Keep UniFFI generated Kotlin bindings and JNA native reflection structures
-keep class com.dorabora.core.** { *; }
-keep class com.sun.jna.** { *; }
-keep class * extends com.sun.jna.** { *; }
-keep class * implements com.sun.jna.** { *; }
-dontwarn java.awt.**
-dontwarn javax.naming.**
-dontwarn com.sun.jna.**

# Keep Mozilla GeckoView JNI & runtime classes
-keep class org.mozilla.gecko.** { *; }
-keep class org.mozilla.geckoview.** { *; }
-dontwarn org.mozilla.**
