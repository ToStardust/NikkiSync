package app.nikkisync.mobile.media;

import android.widget.ImageView;
import java.util.HashMap;
import java.util.Map;
import java.util.WeakHashMap;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.LinkedBlockingQueue;
import javax.net.ssl.HttpsURLConnection;
import java.util.function.BooleanSupplier;

/** Bind and recycle on the UI thread. Workers inspect only the ticket, never the View. */
final class PhotoRequests {
    private final Map<ImageView,Binding> targets=new WeakHashMap<>();
    private int previews;
    // disconnect() can block on a socket. Keep it off the UI and the pools that may be waiting on it.
    private final ThreadPoolExecutor aborts=new ThreadPoolExecutor(0,1,10,TimeUnit.SECONDS,new LinkedBlockingQueue<>());

    static final class Binding {
        private volatile boolean cancelled;
        private volatile HttpsURLConnection connection;
        private final Object client;
        Binding(Object client){this.client=client;}
        private ThreadPoolExecutor pool;
        private FutureTask<Void> task;
        boolean active(){return !cancelled;}
        boolean runningFor(Object owner){return client==owner&&active()&&task!=null&&!task.isDone();}
        void register(HttpsURLConnection next)throws java.io.InterruptedIOException{
            connection=next;
            if(cancelled){
                next.disconnect();
                throw new java.io.InterruptedIOException("Photo request was recycled");
            }
        }
        void clearConnection(){connection=null;}
    }
    Binding bind(ImageView view,Object client){
        cancel(view);
        Binding next=new Binding(client);
        targets.put(view,next);
        return next;
    }
    Binding current(ImageView view){return targets.get(view);}
    void cancel(ImageView view){
        Binding old=targets.remove(view);
        if(old==null)return;
        old.cancelled=true;
        var connection=old.connection;
        if(connection!=null)disconnect(connection,()->old.connection==connection);
        if(old.task!=null){
            old.pool.remove(old.task);
            old.task.cancel(false);
        }
    }

    void disconnect(HttpsURLConnection connection,BooleanSupplier stillOpen){
        try{
            aborts.execute(()->{
                if(stillOpen.getAsBoolean())connection.disconnect();
            });
        }catch(java.util.concurrent.RejectedExecutionException stopped){/* Transfer also disconnects in finally. */}
    }

    void submit(Binding binding,ThreadPoolExecutor pool,boolean preview,Runnable work){
        if(preview)synchronized(this){previews++;}
        binding.pool=pool;
        binding.task=new FutureTask<Void>(work,null){
            @Override protected void done(){
                if(preview)synchronized(PhotoRequests.this){
                    previews--;
                    PhotoRequests.this.notifyAll();
                }
            }
        };
        try{pool.execute(binding.task);}
        catch(java.util.concurrent.RejectedExecutionException stopped){binding.task.cancel(false);}
    }

    synchronized boolean awaitBackgroundTurn(BooleanSupplier current)throws InterruptedException{
        while(previews>0&&current.getAsBoolean())wait();
        return current.getAsBoolean();
    }
    synchronized void wake(){notifyAll();}
    void shutdown(){
        for(var view:new java.util.ArrayList<>(targets.keySet()))cancel(view);
        aborts.shutdown();
    }

    // Track only active keys. A slow transfer must not lock an unrelated photo with a colliding hash.
    private final Map<String,Slot> slots=new HashMap<>();
    Slot retain(String key){
        synchronized(slots){
            Slot slot=slots.computeIfAbsent(key,Slot::new);
            slot.users++;
            return slot;
        }
    }
    final class Slot implements AutoCloseable {
        private final String key;
        private int users;
        private Slot(String key){this.key=key;}
        @Override public void close(){
            synchronized(slots){if(--users==0)slots.remove(key);}
        }
    }
}
