.class public Lfixture/Instance;
.super Ljava/lang/Object;

.method public static bind()V
    .registers 1
    const-string v0, "opened"
    invoke-static {v0}, Lcom/sun/jna/NativeLibrary;->getInstance(Ljava/lang/String;)Lcom/sun/jna/NativeLibrary;
    move-result-object v0
    invoke-static {v0}, Lcom/sun/jna/Native;->register(Lcom/sun/jna/NativeLibrary;)V
    return-void
.end method

.method public static bindWithOptions(Ljava/util/Map;)V
    .registers 2
    const-string v0, "opened_opts"
    invoke-static {v0, p0}, Lcom/sun/jna/NativeLibrary;->getInstance(Ljava/lang/String;Ljava/util/Map;)Lcom/sun/jna/NativeLibrary;
    move-result-object v0
    invoke-static {v0}, Lcom/sun/jna/Native;->register(Lcom/sun/jna/NativeLibrary;)V
    return-void
.end method

.method public static native instance_call()V
.end method
