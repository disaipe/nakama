# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# Rust вызывает Bridge и SecretStore через JNI по именам (android.rs), BackgroundPlugin
# загружается по имени класса (background.rs), аргументы команд разбирает Jackson по
# именам полей: сжатие имён в release сломало бы всё это.
-keep class ru.disaipe.nakama.mobile.Bridge { *; }
-keep class ru.disaipe.nakama.mobile.SecretStore { *; }
-keep class ru.disaipe.nakama.mobile.BackgroundPlugin { *; }
-keep class ru.disaipe.nakama.mobile.BackgroundArgs { *; }
-keep class ru.disaipe.nakama.mobile.DownloadsPlugin { *; }
-keep class ru.disaipe.nakama.mobile.DownloadArgs { *; }
# Kotlin-часть rustls-platform-verifier вызывается только из Rust через JNI.
-keep, includedescriptorclasses class org.rustls.platformverifier.** { *; }
