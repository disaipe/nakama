//! HTTPS на Android. reqwest проверяет сертификат сервера через системное хранилище
//! Android (rustls-platform-verifier): проверщику нужны JVM и контекст приложения,
//! без них первый же HTTPS-запрос паникует. Контекст приложения tao кладёт в
//! ndk-context при создании Activity, до `setup`.

use jni::objects::JObject;
use jni::{Env, JavaVM};

pub fn init() -> Result<(), String> {
    let ctx = ndk_context::android_context();
    // SAFETY: указатели JVM и контекста приложения (глобальная ссылка) положил tao,
    // они живут всё время процесса.
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) };
    vm.attach_current_thread(|env: &mut Env| -> Result<(), jni::errors::Error> {
        // SAFETY: глобальная ссылка tao; JObject не удаляет ссылку при drop.
        let context = unsafe { JObject::from_raw(env, ctx.context().cast()) };
        rustls_platform_verifier::android::init_with_env(env, context)
    })
    .map_err(|e| format!("rustls-platform-verifier: {e}"))
}
